/**
 * NPV2-013：租户与计费 Adapter（TenantPort，方法体逐字平移）。
 */
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import {
  divRound,
  formatDecimal,
  parseDecimal,
  sha256,
} from "@anari/policy-dsl";
import type {
  Acceptance,
  AdverseActionCase,
  AiScoreProposal,
  AiSuggestionLog,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalRiskTier,
  ApprovalStatus,
  AuditRedaction,
  BudgetAllocation,
  BudgetPool,
  Bounty,
  BreakGlassGrant,
  CashGateInput,
  ClawbackCase,
  CompensationTemplate,
  ConsultationOutcome,
  ConflictDeclaration,
  ConsultationType,
  DataSource,
  DataSourceField,
  Deliverable,
  DpiaAssessmentType,
  DiscretionaryPoolReview,
  DpiaRecord,
  DsarRequest,
  DsarRequestType,
  EmployeeNotice,
  EmployeeRepresentation,
  EmploymentContract,
  ESignEnvelope,
  EmploymentContractAmendment,
  EquityExercise,
  EquityGrant,
  EquityVesting,
  ExternalIdentity,
  FairnessCommitment,
  FinancialFact,
  CalibrationSession,
  ManagerTrainingRecord,
  IntegrationConnection,
  IntegrationMapping,
  InboxMessage,
  MetricDefinition,
  ModelCanaryRun,
  ModelEvaluationDataset,
  ModelEvaluationRun,
  ModelRedTeamRun,
  ModelPrompt,
  ModelProviderPolicy,
  PolicyEngineRecord,
  IncentiveAwardBatch,
  IncentiveAwardType,
  NoticeAcknowledgementOverview,
  NoticeType,
  PlatformIdentity,
  PlatformMembership,
  PlatformOrgAssignment,
  PlatformOrgNode,
  PlatformPerson,
  PlatformTenant,
  PlatformUser,
  PilotAcceptanceRun,
  SettlementGoApprovalStage,
  SettlementGoDecision,
  SettlementGoEvent,
  SettlementPayoutScope,
  SubscriptionPlan,
  TenantInvoice,
  TenantInvoiceLineItem,
  TenantInvoiceStatus,
  TenantSubscription,
  TenantSubscriptionStatus,
  PayrollLine,
  PayrollRun,
  PilotEnrollment,
  PolicyAcknowledgement,
  PolicyConsultation,
  PolicyNotice,
  PolicyTestCase,
  PolicyTestRun,
  RepresentationBodyType,
  AppealEvidenceDisclosure,
  RetentionDisposalRequest,
  RetentionPolicy,
  WorkforceSubgroupAttribute,
  WorkforceSubgroupDimension,
  RuleChangeOrder,
  SettlementAcknowledgement,
  SettlementExport,
  SyncSchedule,
  StrategicPoolCase,
  SyncRun,
  TrustSurveyQuestion,
  TrustSurveyReport,
  TrustSurveyResponse,
  TrustSurveyRun,
  WebhookInboxMessage,
  WorkflowRun,
} from "@anari/domain";
import { adverseActionTransitions, assertTransition } from "@anari/domain";
import { ConflictError, NotFoundError } from "../../store.js";
import type { PlatformStore } from "../../platform-store.js";
import { formatInvoiceAmount, now, notFound, surveyAverage, aggregateSurveyReport, iso, isoDate, decimalText, addUtcMonths, computeEquityVesting, money } from "../shared.js";
import type { TenantPort } from "../../store-ports.js";
import type { PgPlatformStoreBase, PgPlatformStoreBaseShape } from "./base.postgres.js";

function assertSettlementGoPilotReport(report: Record<string, unknown>): void {
  if (report.acceptanceContractVersion !== "NPV2-009-D07-v1" || report.pass !== true) {
    throw new ConflictError("SETTLEMENT_GO_PILOT_ACCEPTANCE_CONTRACT_REQUIRED");
  }
  for (const key of ["financial", "evidenceCoverage", "supplement", "review", "dispute"]) {
    const metric = report[key] as Record<string, unknown> | undefined;
    if (!metric || metric.verdict !== "PASS") {
      throw new ConflictError(`SETTLEMENT_GO_PILOT_GATE_NOT_PASS:${key}`);
    }
  }
  const financial = report.financial as Record<string, unknown>;
  if (financial.deltaMicros !== "0" || !Array.isArray(financial.byOrder) || financial.byOrder.length === 0) {
    throw new ConflictError("SETTLEMENT_GO_PER_ORDER_FINANCIAL_EVIDENCE_REQUIRED");
  }
  for (const order of financial.byOrder as Array<Record<string, unknown>>) {
    if (order.verdict !== "PASS" || order.deltaMicros !== "0") {
      throw new ConflictError("SETTLEMENT_GO_PER_ORDER_FINANCIAL_EVIDENCE_INVALID");
    }
  }
  const review = report.review as Record<string, unknown>;
  if (review.pendingDrafts !== 0 || review.unmeasurableReviews !== 0) {
    throw new ConflictError("SETTLEMENT_GO_MANAGER_REVIEW_EVIDENCE_INCOMPLETE");
  }
}

function mapPilotAcceptanceRun(row: QueryResultRow): PilotAcceptanceRun {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    cycleId: row.cycle_id,
    verdict: row.verdict,
    reportHash: String(row.report_hash).trim(),
    sourceSnapshotHash: String(row.source_snapshot_hash).trim(),
    evidenceManifestHash: String(row.evidence_manifest_hash).trim(),
    report: (row.report ?? {}) as Record<string, unknown>,
    inputSnapshot: (row.input_snapshot ?? {}) as Record<string, unknown>,
    recordedBy: row.recorded_by,
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
  };
}

function mapSettlementGoDecision(row: QueryResultRow): SettlementGoDecision {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    pilotAcceptanceRunId: row.pilot_acceptance_run_id,
    cycleId: row.cycle_id,
    reportHash: String(row.report_hash).trim(),
    sourceSnapshotHash: String(row.source_snapshot_hash).trim(),
    evidenceManifestHash: String(row.evidence_manifest_hash).trim(),
    legalEntityRefs: (row.legal_entity_refs ?? []) as string[],
    currencies: (row.currencies ?? []) as string[],
    payoutScopes: (row.payout_scopes ?? []) as SettlementPayoutScope[],
    effectiveFrom: iso(row.effective_from) ?? new Date().toISOString(),
    expiresAt: iso(row.expires_at) ?? new Date().toISOString(),
    status: row.status,
    requestedBy: row.requested_by,
    requestedAt: iso(row.requested_at) ?? new Date().toISOString(),
    financeApprovedBy: row.finance_approved_by ?? undefined,
    financeApprovedAt: iso(row.finance_approved_at),
    managementApprovedBy: row.management_approved_by ?? undefined,
    managementApprovedAt: iso(row.management_approved_at),
    legalApprovedBy: row.legal_approved_by ?? undefined,
    legalApprovedAt: iso(row.legal_approved_at),
    rejectedBy: row.rejected_by ?? undefined,
    rejectedAt: iso(row.rejected_at),
    rejectedStage: row.rejected_stage ?? undefined,
    rejectionReason: row.rejection_reason ?? undefined,
    revokedBy: row.revoked_by ?? undefined,
    revokedAt: iso(row.revoked_at),
    revokeReason: row.revoke_reason ?? undefined,
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
    version: Number(row.version),
  };
}

function mapSettlementGoEvent(row: QueryResultRow): SettlementGoEvent {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    decisionId: row.decision_id,
    sequence: Number(row.sequence),
    eventType: row.event_type,
    actorPersonId: row.actor_person_id,
    actorRole: row.actor_role,
    payload: (row.payload ?? {}) as Record<string, unknown>,
    previousHash: row.previous_hash ? String(row.previous_hash).trim() : undefined,
    eventHash: String(row.event_hash).trim(),
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
  };
}

function sha256Hex(value: unknown): string {
  return sha256(value).replace(/^sha256:/, "");
}

function verifySettlementGoEventChain(events: SettlementGoEvent[]): boolean {
  let previousHash: string | undefined;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (
      event.sequence !== index + 1 ||
      event.previousHash !== previousHash
    ) return false;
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
    if (sha256Hex(core) !== event.eventHash) return false;
    previousHash = event.eventHash;
  }
  return events.length > 0 && events[0]!.eventType === "REQUESTED";
}

export function PgTenantMixin(Base: abstract new (...args: ConstructorParameters<typeof PgPlatformStoreBase>) => PgPlatformStoreBaseShape) {
  return class extends Base implements TenantPort {
    
    async createTenant(input: {
      name: string;
      slug: string;
      defaultTimezone?: string;
      defaultCurrency?: string;
    }): Promise<PlatformTenant> {
      try {
        const { rows } = await this.pool.query(
          `INSERT INTO tenants
            (id, name, slug, default_timezone, default_currency)
           VALUES ($1,$2,$3,$4,$5)
           RETURNING *`,
          [
            randomUUID(),
            input.name,
            input.slug,
            input.defaultTimezone ?? "UTC",
            input.defaultCurrency ?? "CNY",
          ],
        );
        return this.mapTenant(rows[0]);
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          throw new ConflictError(`tenant slug ${input.slug} already exists`);
        }
        throw error;
      }
    }
    
    async listTenants(): Promise<PlatformTenant[]> {
      const { rows } = await this.pool.query(
        "SELECT * FROM tenants ORDER BY created_at DESC",
      );
      return rows.map((row: QueryResultRow) => this.mapTenant(row));
    }
    
    async getTenant(tenantId: string): Promise<PlatformTenant> {
      const { rows } = await this.tenantQuery(tenantId, 
        "SELECT * FROM tenants WHERE id=$1",
        [tenantId],
      );
      if (!rows[0]) notFound("Tenant", tenantId);
      return this.mapTenant(rows[0]);
    }
    
    async updateTenantSettings(input: {
      tenantId: string;
      settings: Record<string, unknown>;
    }): Promise<PlatformTenant> {
      const { rows } = await this.tenantQuery(input.tenantId, 
        `UPDATE tenants
            SET settings = COALESCE(settings, '{}'::jsonb) || $2::jsonb,
                updated_at=now()
          WHERE id=$1
          RETURNING *`,
        [input.tenantId, input.settings],
      );
      if (!rows[0]) notFound("Tenant", input.tenantId);
      return this.mapTenant(rows[0]);
    }
    
    private async appendSettlementGoEvent(
      client: PoolClient,
      input: {
        tenantId: string;
        decisionId: string;
        eventType: SettlementGoEvent["eventType"];
        actorPersonId: string;
        actorRole: string;
        payload: Record<string, unknown>;
      },
    ): Promise<SettlementGoEvent> {
      const { rows: priorRows } = await client.query(
        `SELECT sequence, event_hash FROM settlement_go_events
          WHERE tenant_id=$1 AND decision_id=$2
          ORDER BY sequence DESC LIMIT 1 FOR UPDATE`,
        [input.tenantId, input.decisionId],
      );
      const prior = priorRows[0];
      const eventCore = {
        tenantId: input.tenantId,
        decisionId: input.decisionId,
        sequence: Number(prior?.sequence ?? 0) + 1,
        eventType: input.eventType,
        actorPersonId: input.actorPersonId,
        actorRole: input.actorRole,
        payload: input.payload,
        previousHash: prior?.event_hash ? String(prior.event_hash).trim() : undefined,
        createdAt: now(),
      };
      const eventHash = sha256Hex(eventCore);
      const { rows } = await client.query(
        `INSERT INTO settlement_go_events
          (id, tenant_id, decision_id, sequence, event_type,
           actor_person_id, actor_role, payload, previous_hash,
           event_hash, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)
         RETURNING *`,
        [
          randomUUID(),
          input.tenantId,
          input.decisionId,
          eventCore.sequence,
          input.eventType,
          input.actorPersonId,
          input.actorRole,
          JSON.stringify(input.payload),
          eventCore.previousHash ?? null,
          eventHash,
          eventCore.createdAt,
        ],
      );
      return mapSettlementGoEvent(rows[0]);
    }

    async recordPilotAcceptanceRun(input: {
      tenantId: string;
      cycleId: string;
      verdict: "PASS" | "FAIL";
      reportHash: string;
      sourceSnapshotHash: string;
      evidenceManifestHash: string;
      report: Record<string, unknown>;
      inputSnapshot: Record<string, unknown>;
      recordedBy: string;
    }): Promise<PilotAcceptanceRun> {
      for (const hash of [input.reportHash, input.sourceSnapshotHash, input.evidenceManifestHash]) {
        if (!/^[0-9a-f]{64}$/i.test(hash)) {
          throw new ConflictError("PILOT_ACCEPTANCE_HASH_INVALID");
        }
      }
      if ((input.report.pass === true) !== (input.verdict === "PASS")) {
        throw new ConflictError("PILOT_ACCEPTANCE_VERDICT_MISMATCH");
      }
      if (input.verdict === "PASS") assertSettlementGoPilotReport(input.report);
      return this.transactionFor(input.tenantId, async (client) => {
        const { rows: cycleRows } = await client.query(
          "SELECT id FROM evaluation_cycles WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [input.tenantId, input.cycleId],
        );
        if (!cycleRows[0]) notFound("EvaluationCycle", input.cycleId);
        const { rows: personRows } = await client.query(
          "SELECT id FROM people WHERE tenant_id=$1 AND id=$2",
          [input.tenantId, input.recordedBy],
        );
        if (!personRows[0]) notFound("Person", input.recordedBy);

        const { rows } = await client.query(
          `INSERT INTO pilot_acceptance_runs
            (id, tenant_id, cycle_id, verdict, report_hash,
             source_snapshot_hash, evidence_manifest_hash, report,
             input_snapshot, recorded_by, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,clock_timestamp())
           ON CONFLICT (tenant_id, cycle_id, report_hash) DO NOTHING
           RETURNING *`,
          [
            randomUUID(),
            input.tenantId,
            input.cycleId,
            input.verdict,
            input.reportHash.toLowerCase(),
            input.sourceSnapshotHash.toLowerCase(),
            input.evidenceManifestHash.toLowerCase(),
            JSON.stringify(input.report),
            JSON.stringify(input.inputSnapshot),
            input.recordedBy,
          ],
        );
        if (rows[0]) return mapPilotAcceptanceRun(rows[0]);

        const { rows: existingRows } = await client.query(
          `SELECT * FROM pilot_acceptance_runs
            WHERE tenant_id=$1 AND cycle_id=$2 AND report_hash=$3`,
          [input.tenantId, input.cycleId, input.reportHash.toLowerCase()],
        );
        if (!existingRows[0]) throw new ConflictError("PILOT_ACCEPTANCE_IDEMPOTENCY_CONFLICT");
        const existing = mapPilotAcceptanceRun(existingRows[0]);
        if (
          existing.verdict !== input.verdict ||
          existing.sourceSnapshotHash !== input.sourceSnapshotHash.toLowerCase() ||
          existing.evidenceManifestHash !== input.evidenceManifestHash.toLowerCase()
        ) {
          throw new ConflictError("PILOT_ACCEPTANCE_HASH_COLLISION");
        }
        return existing;
      });
    }

    async getPilotAcceptanceRun(
      tenantId: string,
      runId: string,
    ): Promise<PilotAcceptanceRun> {
      const { rows } = await this.tenantQuery(
        tenantId,
        "SELECT * FROM pilot_acceptance_runs WHERE tenant_id=$1 AND id=$2",
        [tenantId, runId],
      );
      if (!rows[0]) notFound("PilotAcceptanceRun", runId);
      return mapPilotAcceptanceRun(rows[0]);
    }

    async createSettlementGoRequest(input: {
      tenantId: string;
      pilotAcceptanceRunId: string;
      legalEntityRefs: string[];
      currencies: string[];
      payoutScopes: SettlementPayoutScope[];
      effectiveFrom: string;
      expiresAt: string;
      requestedBy: string;
    }): Promise<SettlementGoDecision> {
      const effective = Date.parse(input.effectiveFrom);
      const expiry = Date.parse(input.expiresAt);
      if (!Number.isFinite(effective) || !Number.isFinite(expiry) || expiry <= effective || expiry <= Date.now()) {
        throw new ConflictError("SETTLEMENT_GO_INVALID_EFFECTIVE_WINDOW");
      }
      const legalEntityRefs = [...new Set(input.legalEntityRefs.map((value) => value.trim()).filter(Boolean))];
      const currencies = [...new Set(input.currencies.map((value) => value.trim().toUpperCase()))];
      const payoutScopes = [...new Set(input.payoutScopes)];
      if (legalEntityRefs.length === 0 || legalEntityRefs.length !== input.legalEntityRefs.length) {
        throw new ConflictError("SETTLEMENT_GO_LEGAL_ENTITY_SCOPE_REQUIRED");
      }
      if (currencies.length === 0 || currencies.some((value) => !/^[A-Z]{3}$/.test(value))) {
        throw new ConflictError("SETTLEMENT_GO_CURRENCY_SCOPE_INVALID");
      }
      if (payoutScopes.length === 0 || payoutScopes.length !== input.payoutScopes.length) {
        throw new ConflictError("SETTLEMENT_GO_PAYOUT_SCOPE_REQUIRED");
      }

      return this.transactionFor(input.tenantId, async (client) => {
        // Serialize requests per tenant. The partial unique index is a second line
        // of defence for REQUESTED/partially approved decisions.
        const { rows: tenantRows } = await client.query(
          "SELECT id FROM tenants WHERE id=$1 FOR UPDATE",
          [input.tenantId],
        );
        if (!tenantRows[0]) notFound("Tenant", input.tenantId);
        const { rows: runRows } = await client.query(
          `SELECT * FROM pilot_acceptance_runs
            WHERE tenant_id=$1 AND id=$2 FOR SHARE`,
          [input.tenantId, input.pilotAcceptanceRunId],
        );
        if (!runRows[0]) notFound("PilotAcceptanceRun", input.pilotAcceptanceRunId);
        const run = mapPilotAcceptanceRun(runRows[0]);
        if (run.verdict !== "PASS" || run.report.pass !== true) {
          throw new ConflictError("SETTLEMENT_GO_REQUIRES_PERSISTED_PILOT_PASS");
        }
        const { rows: latestRows } = await client.query(
          `SELECT * FROM pilot_acceptance_runs
            WHERE tenant_id=$1 AND cycle_id=$2
            ORDER BY created_at DESC, id DESC LIMIT 1`,
          [input.tenantId, run.cycleId],
        );
        const latest = latestRows[0] ? mapPilotAcceptanceRun(latestRows[0]) : undefined;
        if (
          !latest ||
          latest.id !== run.id ||
          latest.reportHash !== run.reportHash ||
          latest.sourceSnapshotHash !== run.sourceSnapshotHash ||
          latest.evidenceManifestHash !== run.evidenceManifestHash
        ) {
          throw new ConflictError("SETTLEMENT_GO_PILOT_SNAPSHOT_NOT_LATEST");
        }
        const { rows: people } = await client.query(
          "SELECT id FROM people WHERE tenant_id=$1 AND id=$2",
          [input.tenantId, input.requestedBy],
        );
        if (!people[0]) notFound("Person", input.requestedBy);
        const { rows: inFlight } = await client.query(
          `SELECT id FROM settlement_go_decisions
            WHERE tenant_id=$1
              AND status IN ('REQUESTED','FINANCE_APPROVED','MANAGEMENT_APPROVED')
            LIMIT 1 FOR UPDATE`,
          [input.tenantId],
        );
        if (inFlight[0]) throw new ConflictError("SETTLEMENT_GO_REQUEST_ALREADY_IN_PROGRESS");
        const { rows: active } = await client.query(
          `SELECT id FROM settlement_go_decisions
            WHERE tenant_id=$1 AND status='APPROVED'
              AND effective_from <= now() AND expires_at > now()
            LIMIT 1 FOR UPDATE`,
          [input.tenantId],
        );
        if (active[0]) throw new ConflictError("SETTLEMENT_GO_ALREADY_ACTIVE");

        const { rows } = await client.query(
          `INSERT INTO settlement_go_decisions
            (id, tenant_id, pilot_acceptance_run_id, cycle_id,
             report_hash, source_snapshot_hash, evidence_manifest_hash,
             legal_entity_refs, currencies, payout_scopes, effective_from,
             expires_at, status, requested_by, requested_at,
             created_at, updated_at, version)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
                   'REQUESTED',$13,$14,$14,$14,1)
           RETURNING *`,
          [
            randomUUID(),
            input.tenantId,
            run.id,
            run.cycleId,
            run.reportHash,
            run.sourceSnapshotHash,
            run.evidenceManifestHash,
            legalEntityRefs,
            currencies,
            payoutScopes,
            new Date(effective).toISOString(),
            new Date(expiry).toISOString(),
            input.requestedBy,
            now(),
          ],
        );
        const decision = mapSettlementGoDecision(rows[0]);
        await this.appendSettlementGoEvent(client, {
          tenantId: input.tenantId,
          decisionId: decision.id,
          eventType: "REQUESTED",
          actorPersonId: input.requestedBy,
          actorRole: "TENANT_ADMIN",
          payload: {
            pilotAcceptanceRunId: run.id,
            cycleId: run.cycleId,
            reportHash: run.reportHash,
            sourceSnapshotHash: run.sourceSnapshotHash,
            evidenceManifestHash: run.evidenceManifestHash,
            legalEntityRefs,
            currencies,
            payoutScopes,
            effectiveFrom: decision.effectiveFrom,
            expiresAt: decision.expiresAt,
          },
        });
        return decision;
      });
    }

    async approveSettlementGo(input: {
      tenantId: string;
      decisionId: string;
      stage: SettlementGoApprovalStage;
      approvedBy: string;
    }): Promise<SettlementGoDecision> {
      return this.transactionFor(input.tenantId, async (client) => {
        const { rows } = await client.query(
          `SELECT * FROM settlement_go_decisions
            WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
          [input.tenantId, input.decisionId],
        );
        if (!rows[0]) notFound("SettlementGoDecision", input.decisionId);
        const decision = mapSettlementGoDecision(rows[0]);
        const { rows: people } = await client.query(
          "SELECT id FROM people WHERE tenant_id=$1 AND id=$2",
          [input.tenantId, input.approvedBy],
        );
        if (!people[0]) notFound("Person", input.approvedBy);
        const priorApprovers = [
          decision.requestedBy,
          decision.financeApprovedBy,
          decision.managementApprovedBy,
          decision.legalApprovedBy,
        ].filter((value): value is string => Boolean(value));
        if (priorApprovers.includes(input.approvedBy)) {
          throw new ConflictError("SETTLEMENT_GO_SEPARATION_OF_DUTIES");
        }
        const requiredStatus: Record<SettlementGoApprovalStage, SettlementGoDecision["status"]> = {
          FINANCE: "REQUESTED",
          MANAGEMENT: "FINANCE_APPROVED",
          LEGAL: "MANAGEMENT_APPROVED",
        };
        if (decision.status !== requiredStatus[input.stage]) {
          throw new ConflictError("SETTLEMENT_GO_APPROVAL_OUT_OF_ORDER");
        }

        const timestamp = now();
        let sql: string;
        if (input.stage === "FINANCE") {
          sql = `UPDATE settlement_go_decisions
                    SET finance_approved_by=$3, finance_approved_at=$4,
                        status='FINANCE_APPROVED', updated_at=$4, version=version+1
                  WHERE tenant_id=$1 AND id=$2 RETURNING *`;
        } else if (input.stage === "MANAGEMENT") {
          sql = `UPDATE settlement_go_decisions
                    SET management_approved_by=$3, management_approved_at=$4,
                        status='MANAGEMENT_APPROVED', updated_at=$4, version=version+1
                  WHERE tenant_id=$1 AND id=$2 RETURNING *`;
        } else {
          sql = `UPDATE settlement_go_decisions
                    SET legal_approved_by=$3, legal_approved_at=$4,
                        status='APPROVED', updated_at=$4, version=version+1
                  WHERE tenant_id=$1 AND id=$2 RETURNING *`;
        }
        const { rows: updated } = await client.query(sql, [
          input.tenantId,
          input.decisionId,
          input.approvedBy,
          timestamp,
        ]);
        const result = mapSettlementGoDecision(updated[0]);
        await this.appendSettlementGoEvent(client, {
          tenantId: input.tenantId,
          decisionId: input.decisionId,
          eventType: `${input.stage}_APPROVED` as SettlementGoEvent["eventType"],
          actorPersonId: input.approvedBy,
          actorRole: input.stage,
          payload: { stage: input.stage, status: result.status, version: result.version },
        });
        return result;
      });
    }

    async rejectSettlementGo(input: {
      tenantId: string;
      decisionId: string;
      stage: SettlementGoApprovalStage;
      rejectedBy: string;
      reason: string;
    }): Promise<SettlementGoDecision> {
      return this.transactionFor(input.tenantId, async (client) => {
        const { rows } = await client.query(
          `SELECT * FROM settlement_go_decisions
            WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
          [input.tenantId, input.decisionId],
        );
        if (!rows[0]) notFound("SettlementGoDecision", input.decisionId);
        const decision = mapSettlementGoDecision(rows[0]);
        const { rows: people } = await client.query(
          "SELECT id FROM people WHERE tenant_id=$1 AND id=$2",
          [input.tenantId, input.rejectedBy],
        );
        if (!people[0]) notFound("Person", input.rejectedBy);
        const approvers = [
          decision.requestedBy,
          decision.financeApprovedBy,
          decision.managementApprovedBy,
          decision.legalApprovedBy,
        ].filter((value): value is string => Boolean(value));
        if (approvers.includes(input.rejectedBy)) {
          throw new ConflictError("SETTLEMENT_GO_SEPARATION_OF_DUTIES");
        }
        const reason = input.reason.trim();
        if (reason.length < 3) throw new ConflictError("SETTLEMENT_GO_REJECTION_REASON_REQUIRED");
        const expectedStatus: Record<SettlementGoApprovalStage, SettlementGoDecision["status"]> = {
          FINANCE: "REQUESTED",
          MANAGEMENT: "FINANCE_APPROVED",
          LEGAL: "MANAGEMENT_APPROVED",
        };
        if (decision.status !== expectedStatus[input.stage]) {
          throw new ConflictError("SETTLEMENT_GO_APPROVAL_OUT_OF_ORDER");
        }
        const timestamp = now();
        const { rows: updated } = await client.query(
          `UPDATE settlement_go_decisions
              SET status='REJECTED', rejected_by=$3, rejected_at=$4,
                  rejected_stage=$5, rejection_reason=$6,
                  updated_at=$4, version=version+1
            WHERE tenant_id=$1 AND id=$2
            RETURNING *`,
          [input.tenantId, input.decisionId, input.rejectedBy, timestamp, input.stage, reason],
        );
        const result = mapSettlementGoDecision(updated[0]);
        await this.appendSettlementGoEvent(client, {
          tenantId: input.tenantId,
          decisionId: input.decisionId,
          eventType: "REJECTED",
          actorPersonId: input.rejectedBy,
          actorRole: input.stage,
          payload: { stage: input.stage, reason, version: result.version },
        });
        return result;
      });
    }

    async revokeSettlementGo(input: {
      tenantId: string;
      decisionId: string;
      revokedBy: string;
      reason: string;
    }): Promise<SettlementGoDecision> {
      return this.transactionFor(input.tenantId, async (client) => {
        const { rows } = await client.query(
          `SELECT * FROM settlement_go_decisions
            WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
          [input.tenantId, input.decisionId],
        );
        if (!rows[0]) notFound("SettlementGoDecision", input.decisionId);
        const decision = mapSettlementGoDecision(rows[0]);
        const { rows: people } = await client.query(
          "SELECT id FROM people WHERE tenant_id=$1 AND id=$2",
          [input.tenantId, input.revokedBy],
        );
        if (!people[0]) notFound("Person", input.revokedBy);
        if (decision.status !== "APPROVED") throw new ConflictError("SETTLEMENT_GO_NOT_ACTIVE");
        const reason = input.reason.trim();
        if (reason.length < 3) throw new ConflictError("SETTLEMENT_GO_REVOCATION_REASON_REQUIRED");
        const timestamp = now();
        const { rows: updated } = await client.query(
          `UPDATE settlement_go_decisions
              SET status='REVOKED', revoked_by=$3, revoked_at=$4,
                  revoke_reason=$5, updated_at=$4, version=version+1
            WHERE tenant_id=$1 AND id=$2
            RETURNING *`,
          [input.tenantId, input.decisionId, input.revokedBy, timestamp, reason],
        );
        const result = mapSettlementGoDecision(updated[0]);
        await this.appendSettlementGoEvent(client, {
          tenantId: input.tenantId,
          decisionId: input.decisionId,
          eventType: "REVOKED",
          actorPersonId: input.revokedBy,
          actorRole: "ADMIN",
          payload: { reason, version: result.version },
        });
        return result;
      });
    }

    /**
     * Execute a payout while holding a shared lock on its D-07 authorization
     * row and pilot cycle. revokeSettlementGo() takes FOR UPDATE on the same
     * decision row; recordPilotAcceptanceRun() takes FOR UPDATE on the cycle.
     * Therefore an action and a revocation/new pilot snapshot are serialized:
     * either the action completes first, or it observes NO-GO.
     */
    async withSettlementGoAuthorization<T>(
      input: {
        tenantId: string;
        payoutScope: SettlementPayoutScope;
        currency?: string;
        legalEntityRefs?: string[];
      },
      operation: () => Promise<T>,
    ): Promise<{ authorized: false } | { authorized: true; value: T }> {
      return this.transactionFor(input.tenantId, async (client) => {
        const { rows } = await client.query(
          `SELECT * FROM settlement_go_decisions
            WHERE tenant_id=$1 AND status='APPROVED'
              AND effective_from <= now() AND expires_at > now()
            ORDER BY legal_approved_at DESC, id DESC
            FOR SHARE`,
          [input.tenantId],
        );
        for (const row of rows) {
          const decision = mapSettlementGoDecision(row);
          // Hold the cycle row too: a newer pilot report invalidates GO and
          // recordPilotAcceptanceRun takes FOR UPDATE before appending it.
          const { rows: cycleRows } = await client.query(
            `SELECT id FROM evaluation_cycles
              WHERE tenant_id=$1 AND id=$2 FOR SHARE`,
            [input.tenantId, decision.cycleId],
          );
          if (!cycleRows[0]) continue;

          const { rows: runRows } = await client.query(
            `SELECT * FROM pilot_acceptance_runs
              WHERE tenant_id=$1 AND id=$2 AND cycle_id=$3`,
            [input.tenantId, decision.pilotAcceptanceRunId, decision.cycleId],
          );
          if (!runRows[0]) continue;
          const run = mapPilotAcceptanceRun(runRows[0]);
          if (
            run.verdict !== "PASS" ||
            run.report.pass !== true ||
            run.cycleId !== decision.cycleId ||
            run.reportHash !== decision.reportHash ||
            run.sourceSnapshotHash !== decision.sourceSnapshotHash ||
            run.evidenceManifestHash !== decision.evidenceManifestHash
          ) continue;

          const { rows: latestRows } = await client.query(
            `SELECT * FROM pilot_acceptance_runs
              WHERE tenant_id=$1 AND cycle_id=$2
              ORDER BY created_at DESC, id DESC LIMIT 1`,
            [input.tenantId, decision.cycleId],
          );
          if (!latestRows[0]) continue;
          const latest = mapPilotAcceptanceRun(latestRows[0]);
          if (
            latest.id !== run.id ||
            latest.reportHash !== decision.reportHash ||
            latest.sourceSnapshotHash !== decision.sourceSnapshotHash ||
            latest.evidenceManifestHash !== decision.evidenceManifestHash
          ) continue;

          const { rows: eventRows } = await client.query(
            `SELECT * FROM settlement_go_events
              WHERE tenant_id=$1 AND decision_id=$2 ORDER BY sequence`,
            [input.tenantId, decision.id],
          );
          const events = eventRows.map(mapSettlementGoEvent);
          const expectedTypes = ["REQUESTED", "FINANCE_APPROVED", "MANAGEMENT_APPROVED", "LEGAL_APPROVED"];
          if (
            !verifySettlementGoEventChain(events) ||
            events.length !== expectedTypes.length ||
            events.some((event, index) => event.eventType !== expectedTypes[index]) ||
            events[0]!.actorPersonId !== decision.requestedBy ||
            events[1]!.actorPersonId !== decision.financeApprovedBy ||
            events[2]!.actorPersonId !== decision.managementApprovedBy ||
            events[3]!.actorPersonId !== decision.legalApprovedBy ||
            events[0]!.actorRole !== "TENANT_ADMIN" ||
            events[1]!.actorRole !== "FINANCE" ||
            events[2]!.actorRole !== "MANAGEMENT" ||
            events[3]!.actorRole !== "LEGAL" ||
            events[1]!.payload.stage !== "FINANCE" ||
            events[1]!.payload.status !== "FINANCE_APPROVED" ||
            events[2]!.payload.stage !== "MANAGEMENT" ||
            events[2]!.payload.status !== "MANAGEMENT_APPROVED" ||
            events[3]!.payload.stage !== "LEGAL" ||
            events[3]!.payload.status !== "APPROVED" ||
            new Set(events.map((event) => event.actorPersonId)).size !== 4 ||
            decision.version !== 4
          ) continue;

          const requestPayload = events[0]!.payload;
          if (
            requestPayload.pilotAcceptanceRunId !== decision.pilotAcceptanceRunId ||
            requestPayload.cycleId !== decision.cycleId ||
            requestPayload.reportHash !== decision.reportHash ||
            requestPayload.sourceSnapshotHash !== decision.sourceSnapshotHash ||
            requestPayload.evidenceManifestHash !== decision.evidenceManifestHash ||
            JSON.stringify(requestPayload.legalEntityRefs) !== JSON.stringify(decision.legalEntityRefs) ||
            JSON.stringify(requestPayload.currencies) !== JSON.stringify(decision.currencies) ||
            JSON.stringify(requestPayload.payoutScopes) !== JSON.stringify(decision.payoutScopes) ||
            requestPayload.effectiveFrom !== decision.effectiveFrom ||
            requestPayload.expiresAt !== decision.expiresAt
          ) continue;

          if (!decision.payoutScopes.includes(input.payoutScope)) {
            return { authorized: false };
          }
          if (
            input.currency &&
            !decision.currencies.includes(input.currency.trim().toUpperCase())
          ) return { authorized: false };
          if (
            input.legalEntityRefs &&
            (
              input.legalEntityRefs.length === 0 ||
              input.legalEntityRefs.some(
                (value) => !decision.legalEntityRefs.includes(value.trim()),
              )
            )
          ) return { authorized: false };

          // The row locks remain held until this callback's durable operation
          // returns or throws. Revocation cannot overtake an in-flight payout.
          return { authorized: true, value: await operation() };
        }
        return { authorized: false };
      });
    }

    async getActiveSettlementGo(tenantId: string): Promise<SettlementGoDecision | null> {
      return this.transactionFor(tenantId, async (client) => {
        const { rows } = await client.query(
          `SELECT * FROM settlement_go_decisions
            WHERE tenant_id=$1 AND status='APPROVED'
              AND effective_from <= now() AND expires_at > now()
            ORDER BY legal_approved_at DESC, id DESC`,
          [tenantId],
        );
        for (const row of rows) {
          const decision = mapSettlementGoDecision(row);
          const { rows: runRows } = await client.query(
            `SELECT * FROM pilot_acceptance_runs
              WHERE tenant_id=$1 AND id=$2 AND cycle_id=$3`,
            [tenantId, decision.pilotAcceptanceRunId, decision.cycleId],
          );
          if (!runRows[0]) continue;
          const run = mapPilotAcceptanceRun(runRows[0]);
          if (
            run.verdict !== "PASS" ||
            run.report.pass !== true ||
            run.cycleId !== decision.cycleId ||
            run.reportHash !== decision.reportHash ||
            run.sourceSnapshotHash !== decision.sourceSnapshotHash ||
            run.evidenceManifestHash !== decision.evidenceManifestHash
          ) continue;
          const { rows: latestRows } = await client.query(
            `SELECT * FROM pilot_acceptance_runs
              WHERE tenant_id=$1 AND cycle_id=$2
              ORDER BY created_at DESC, id DESC LIMIT 1`,
            [tenantId, decision.cycleId],
          );
          if (!latestRows[0]) continue;
          const latest = mapPilotAcceptanceRun(latestRows[0]);
          if (
            latest.id !== run.id ||
            latest.reportHash !== decision.reportHash ||
            latest.sourceSnapshotHash !== decision.sourceSnapshotHash ||
            latest.evidenceManifestHash !== decision.evidenceManifestHash
          ) continue;

          const { rows: eventRows } = await client.query(
            `SELECT * FROM settlement_go_events
              WHERE tenant_id=$1 AND decision_id=$2 ORDER BY sequence`,
            [tenantId, decision.id],
          );
          const events = eventRows.map(mapSettlementGoEvent);
          if (!verifySettlementGoEventChain(events)) continue;
          const expectedTypes = ["REQUESTED", "FINANCE_APPROVED", "MANAGEMENT_APPROVED", "LEGAL_APPROVED"];
          if (
            events.length !== expectedTypes.length ||
            events.some((event, index) => event.eventType !== expectedTypes[index])
          ) continue;
          if (
            events[0]!.actorPersonId !== decision.requestedBy ||
            events[1]!.actorPersonId !== decision.financeApprovedBy ||
            events[2]!.actorPersonId !== decision.managementApprovedBy ||
            events[3]!.actorPersonId !== decision.legalApprovedBy ||
            new Set(events.map((event) => event.actorPersonId)).size !== 4 ||
            decision.version !== 4
          ) continue;
          const requestPayload = events[0]!.payload;
          if (
            events[0]!.actorRole !== "TENANT_ADMIN" ||
            events[1]!.actorRole !== "FINANCE" ||
            events[2]!.actorRole !== "MANAGEMENT" ||
            events[3]!.actorRole !== "LEGAL" ||
            events[1]!.payload.stage !== "FINANCE" ||
            events[1]!.payload.status !== "FINANCE_APPROVED" ||
            events[2]!.payload.stage !== "MANAGEMENT" ||
            events[2]!.payload.status !== "MANAGEMENT_APPROVED" ||
            events[3]!.payload.stage !== "LEGAL" ||
            events[3]!.payload.status !== "APPROVED" ||
            requestPayload.pilotAcceptanceRunId !== decision.pilotAcceptanceRunId ||
            requestPayload.cycleId !== decision.cycleId ||
            requestPayload.reportHash !== decision.reportHash ||
            requestPayload.sourceSnapshotHash !== decision.sourceSnapshotHash ||
            requestPayload.evidenceManifestHash !== decision.evidenceManifestHash ||
            JSON.stringify(requestPayload.legalEntityRefs) !== JSON.stringify(decision.legalEntityRefs) ||
            JSON.stringify(requestPayload.currencies) !== JSON.stringify(decision.currencies) ||
            JSON.stringify(requestPayload.payoutScopes) !== JSON.stringify(decision.payoutScopes) ||
            requestPayload.effectiveFrom !== decision.effectiveFrom ||
            requestPayload.expiresAt !== decision.expiresAt
          ) continue;
          return decision;
        }
        return null;
      });
    }

    async listSettlementGoDecisions(tenantId: string): Promise<SettlementGoDecision[]> {
      const { rows } = await this.tenantQuery(
        tenantId,
        "SELECT * FROM settlement_go_decisions WHERE tenant_id=$1 ORDER BY created_at DESC",
        [tenantId],
      );
      return rows.map(mapSettlementGoDecision);
    }

    async listSettlementGoEvents(
      tenantId: string,
      decisionId: string,
    ): Promise<SettlementGoEvent[]> {
      const { rows: decisionRows } = await this.tenantQuery(
        tenantId,
        "SELECT id FROM settlement_go_decisions WHERE tenant_id=$1 AND id=$2",
        [tenantId, decisionId],
      );
      if (!decisionRows[0]) notFound("SettlementGoDecision", decisionId);
      const { rows } = await this.tenantQuery(
        tenantId,
        `SELECT * FROM settlement_go_events
          WHERE tenant_id=$1 AND decision_id=$2 ORDER BY sequence`,
        [tenantId, decisionId],
      );
      return rows.map(mapSettlementGoEvent);
    }

    async createSubscriptionPlan(input: {
      code: string;
      name: string;
      description?: string;
      monthlyPrice: string;
      currency: string;
      seatLimit: number;
      trialDays: number;
      features: string[];
      active?: boolean;
    }): Promise<SubscriptionPlan> {
      const { rows } = await this.pool.query(
        `INSERT INTO subscription_plans
           (code, name, description, monthly_price, currency, seat_limit,
            trial_days, features, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
         ON CONFLICT (code) DO UPDATE SET
           name = EXCLUDED.name,
           description = EXCLUDED.description,
           monthly_price = EXCLUDED.monthly_price,
           currency = EXCLUDED.currency,
           seat_limit = EXCLUDED.seat_limit,
           trial_days = EXCLUDED.trial_days,
           features = EXCLUDED.features,
           active = EXCLUDED.active
         RETURNING *`,
        [
          input.code,
          input.name,
          input.description ?? null,
          input.monthlyPrice,
          input.currency,
          input.seatLimit,
          input.trialDays,
          JSON.stringify(input.features),
          input.active ?? true,
        ],
      );
      return this.mapSubscriptionPlan(rows[0]);
    }
    
    async listSubscriptionPlans(
      activeOnly = false,
    ): Promise<SubscriptionPlan[]> {
      const { rows } = await this.pool.query(
        activeOnly
          ? "SELECT * FROM subscription_plans WHERE active ORDER BY created_at"
          : "SELECT * FROM subscription_plans ORDER BY created_at",
      );
      return rows.map((row: QueryResultRow) => this.mapSubscriptionPlan(row));
    }
    
    async setTenantSubscription(input: {
      tenantId: string;
      planCode: string;
      status: TenantSubscriptionStatus;
      seats: number;
      currentPeriodStart: string;
      currentPeriodEnd: string;
      trialEndsAt?: string;
      cancelReason?: string;
    }): Promise<TenantSubscription> {
      await this.assertTenant(input.tenantId);
      const plan = await this.tenantQuery(input.tenantId, 
        "SELECT * FROM subscription_plans WHERE code=$1",
        [input.planCode],
      );
      if (plan.rows.length === 0) notFound("SubscriptionPlan", input.planCode);
      const { rows } = await this.tenantQuery(input.tenantId, 
        `INSERT INTO tenant_subscriptions
           (tenant_id, plan_id, status, seats, current_period_start,
            current_period_end, trial_ends_at, canceled_at, cancel_reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,
                 CASE WHEN $3 = 'CANCELED' THEN now() END,
                 $8)
         ON CONFLICT (tenant_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           status = EXCLUDED.status,
           seats = EXCLUDED.seats,
           current_period_start = EXCLUDED.current_period_start,
           current_period_end = EXCLUDED.current_period_end,
           trial_ends_at = EXCLUDED.trial_ends_at,
           canceled_at =
             CASE WHEN EXCLUDED.status = 'CANCELED'
                  THEN COALESCE(tenant_subscriptions.canceled_at, now())
                  ELSE NULL END,
           cancel_reason = EXCLUDED.cancel_reason,
           updated_at = now()
         RETURNING *`,
        [
          input.tenantId,
          plan.rows[0].id,
          input.status,
          input.seats,
          input.currentPeriodStart,
          input.currentPeriodEnd,
          input.trialEndsAt ?? null,
          input.cancelReason ?? null,
        ],
      );
      return this.mapTenantSubscription(rows[0], plan.rows[0]);
    }
    
    async getTenantSubscription(
      tenantId: string,
    ): Promise<TenantSubscription | null> {
      const { rows } = await this.tenantQuery(tenantId, 
        `SELECT s.*, p.code AS plan_code, p.name AS plan_name
           FROM tenant_subscriptions s
           JOIN subscription_plans p ON p.id = s.plan_id
          WHERE s.tenant_id = $1`,
        [tenantId],
      );
      if (rows.length === 0) return null;
      return this.mapTenantSubscription(rows[0]);
    }
    
    async createInvoice(input: {
      tenantId: string;
      lineItems: TenantInvoiceLineItem[];
      periodStart?: string;
      periodEnd?: string;
      dueDate?: string;
    }): Promise<TenantInvoice> {
      const subscription = await this.getTenantSubscription(input.tenantId);
      if (!subscription) notFound("TenantSubscription", input.tenantId);
      const plan = await this.tenantQuery(input.tenantId, 
        "SELECT * FROM subscription_plans WHERE id=$1",
        [subscription.planId],
      );
      const total = input.lineItems.reduce(
        (sum, item) => sum + parseDecimal(item.amount),
        0n,
      );
      const { rows } = await this.tenantQuery(input.tenantId, 
        `INSERT INTO invoices
           (tenant_id, subscription_id, number, currency, line_items,
            total_amount, period_start, period_end, due_date)
         VALUES ($1,$2,
                 'INV-' || to_char(now(),'YYYYMM') || '-' ||
                 lpad((SELECT count(*)::text FROM invoices WHERE tenant_id=$1) + 1, 4, '0'),
                 $3, $4::jsonb, $5, $6, $7, $8)
         RETURNING *`,
        [
          input.tenantId,
          subscription.id,
          plan.rows[0]?.currency ?? "CNY",
          JSON.stringify(input.lineItems),
          formatInvoiceAmount(total),
          input.periodStart ?? null,
          input.periodEnd ?? null,
          input.dueDate ?? null,
        ],
      );
      return this.mapInvoice(rows[0]);
    }
    
    async listInvoices(tenantId: string): Promise<TenantInvoice[]> {
      const { rows } = await this.tenantQuery(tenantId, 
        "SELECT * FROM invoices WHERE tenant_id=$1 ORDER BY created_at DESC",
        [tenantId],
      );
      return rows.map((row: QueryResultRow) => this.mapInvoice(row));
    }
    
    async setInvoiceStatus(input: {
      invoiceId: string;
      status: TenantInvoiceStatus;
    }): Promise<TenantInvoice> {
      const { rows } = await this.platformQuery(
        `UPDATE invoices SET
           status = $2,
           issued_at = CASE WHEN $2 = 'ISSUED'
                            THEN COALESCE(issued_at, now()) ELSE issued_at END,
           paid_at = CASE WHEN $2 = 'PAID'
                          THEN COALESCE(paid_at, now()) ELSE paid_at END
         WHERE id = $1
         RETURNING *`,
        [input.invoiceId, input.status],
      );
      if (rows.length === 0) notFound("Invoice", input.invoiceId);
      return this.mapInvoice(rows[0]);
    }
    
    async linkPersonUser(input: {
      tenantId: string;
      personId: string;
      userId: string;
    }): Promise<PlatformPerson> {
      try {
        const { rows } = await this.tenantQuery(input.tenantId, 
          `UPDATE people SET user_id=$3, updated_at=now()
            WHERE tenant_id=$1 AND id=$2
            RETURNING *`,
          [input.tenantId, input.personId, input.userId],
        );
        if (!rows[0]) notFound("Person", input.personId);
        return this.mapPerson(rows[0]);
      } catch (error) {
        const code = (error as { code?: string }).code;
        const constraint = (error as { constraint?: string }).constraint;
        if (code === "23505" && constraint === "uq_people_tenant_user") {
          throw new ConflictError(
            `user ${input.userId} is already linked to a person in this tenant`,
          );
        }
        if (code === "23503") {
          throw new NotFoundError(`User ${input.userId} not found`);
        }
        throw error;
      }
    }
    
    async createOrgNode(input: {
      tenantId: string;
      name: string;
      nodeType: string;
      parentId?: string;
      externalId?: string;
    }): Promise<PlatformOrgNode> {
      let parentPath: string | undefined;
      if (input.parentId) {
        const { rows } = await this.tenantQuery(input.tenantId, 
          "SELECT path FROM org_nodes WHERE tenant_id=$1 AND id=$2",
          [input.tenantId, input.parentId],
        );
        if (!rows[0]) notFound("OrgNode", input.parentId);
        parentPath = rows[0].path ?? undefined;
      }
      try {
        const { rows } = await this.tenantQuery(input.tenantId, 
          `INSERT INTO org_nodes
            (id, tenant_id, parent_id, node_type, name, path, external_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING *`,
          [
            randomUUID(),
            input.tenantId,
            input.parentId ?? null,
            input.nodeType,
            input.name,
            parentPath ? `${parentPath}/${input.name}` : `/${input.name}`,
            input.externalId ?? null,
          ],
        );
        return this.mapOrgNode(rows[0]);
      } catch (error) {
        if ((error as { code?: string }).code === "23503") {
          throw new NotFoundError("tenant or parent org node not found");
        }
        throw error;
      }
    }
    
    async listOrgNodes(tenantId: string): Promise<PlatformOrgNode[]> {
      await this.assertTenant(tenantId);
      const { rows } = await this.tenantQuery(tenantId, 
        `SELECT * FROM org_nodes
          WHERE tenant_id=$1
          ORDER BY COALESCE(path, name), name`,
        [tenantId],
      );
      return rows.map((row: QueryResultRow) => this.mapOrgNode(row));
    }
    
    async assignPersonOrg(input: {
      tenantId: string;
      personId: string;
      orgNodeId: string;
      validFrom: string;
      validTo?: string;
      allocation?: string;
    }): Promise<PlatformOrgAssignment> {
      try {
        const { rows } = await this.tenantQuery(input.tenantId, 
          `INSERT INTO person_org_assignments
            (id, tenant_id, person_id, org_node_id, valid_from, valid_to,
             allocation)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING *`,
          [
            randomUUID(),
            input.tenantId,
            input.personId,
            input.orgNodeId,
            input.validFrom,
            input.validTo ?? null,
            input.allocation ?? null,
          ],
        );
        return this.mapOrgAssignment(rows[0]);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "23503") {
          throw new NotFoundError("person or org node not found");
        }
        if (code === "23514") {
          throw new ConflictError(
            "assignment violates date or allocation constraints",
          );
        }
        throw error;
      }
    }
    
    async setPersonManager(input: {
      tenantId: string;
      personId: string;
      managerPersonId: string | null;
    }): Promise<PlatformPerson> {
      const { rows: personRows } = await this.tenantQuery(input.tenantId, 
        "SELECT id FROM people WHERE tenant_id=$1 AND id=$2",
        [input.tenantId, input.personId],
      );
      if (!personRows[0]) notFound("Person", input.personId);
  
      if (input.managerPersonId === null) {
        const { rows } = await this.tenantQuery(input.tenantId, 
          `UPDATE people SET manager_person_id=NULL, updated_at=now()
            WHERE tenant_id=$1 AND id=$2
            RETURNING *`,
          [input.tenantId, input.personId],
        );
        return this.mapPerson(rows[0]);
      }
  
      if (input.managerPersonId === input.personId) {
        throw new ConflictError("a person cannot be their own manager");
      }
      const { rows: managerRows } = await this.tenantQuery(input.tenantId, 
        "SELECT id FROM people WHERE tenant_id=$1 AND id=$2",
        [input.tenantId, input.managerPersonId],
      );
      if (!managerRows[0]) notFound("Person", input.managerPersonId);
  
      const { rows: cycleRows } = await this.tenantQuery(input.tenantId, 
        `WITH RECURSIVE chain AS (
           SELECT id, manager_person_id
             FROM people
            WHERE tenant_id=$1 AND id=$2
           UNION ALL
           SELECT p.id, p.manager_person_id
             FROM people p
             JOIN chain c
               ON p.id = c.manager_person_id AND p.tenant_id=$1
         )
         SELECT 1 FROM chain WHERE id=$3 LIMIT 1`,
        [input.tenantId, input.managerPersonId, input.personId],
      );
      if (cycleRows[0]) {
        throw new ConflictError("manager assignment would create a cycle");
      }
      const { rows } = await this.tenantQuery(input.tenantId, 
        `UPDATE people SET manager_person_id=$3, updated_at=now()
          WHERE tenant_id=$1 AND id=$2
          RETURNING *`,
        [input.tenantId, input.personId, input.managerPersonId],
      );
      return this.mapPerson(rows[0]);
    }
  };
}
