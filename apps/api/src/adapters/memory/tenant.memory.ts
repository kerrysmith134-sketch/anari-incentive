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
import type { MemoryPlatformStoreBase, MemoryPlatformStoreBaseShape } from "./base.memory.js";

function sha256Hex(value: unknown): string {
  return sha256(value).replace(/^sha256:/, "");
}

function verifySettlementGoEventChain(events: SettlementGoEvent[]): boolean {
  let previousHash: string | undefined;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.sequence !== index + 1 || event.previousHash !== previousHash) return false;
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

export function MemoryTenantMixin(Base: abstract new (...args: ConstructorParameters<typeof MemoryPlatformStoreBase>) => MemoryPlatformStoreBaseShape) {
  return class extends Base implements TenantPort {
    
    async createTenant(input: {
      name: string;
      slug: string;
      defaultTimezone?: string;
      defaultCurrency?: string;
    }): Promise<PlatformTenant> {
      if ([...this.tenants.values()].some((tenant) => tenant.slug === input.slug)) {
        throw new ConflictError(`tenant slug ${input.slug} already exists`);
      }
      const tenant: PlatformTenant = {
        id: randomUUID(),
        name: input.name,
        slug: input.slug,
        status: "ACTIVE",
        defaultTimezone: input.defaultTimezone ?? "UTC",
        defaultCurrency: input.defaultCurrency ?? "CNY",
        settings: {},
        createdAt: now(),
      };
      this.tenants.set(tenant.id, tenant);
      return tenant;
    }
    
    async listTenants(): Promise<PlatformTenant[]> {
      return [...this.tenants.values()].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    }
    
    async getTenant(tenantId: string): Promise<PlatformTenant> {
      const tenant = this.tenants.get(tenantId);
      if (!tenant) notFound("Tenant", tenantId);
      return tenant;
    }
    
    async updateTenantSettings(input: {
      tenantId: string;
      settings: Record<string, unknown>;
    }): Promise<PlatformTenant> {
      const tenant = await this.getTenant(input.tenantId);
      tenant.settings = {
        ...(tenant.settings ?? {}),
        ...input.settings,
      };
      return tenant;
    }
    
    private appendSettlementGoEvent(
      decision: SettlementGoDecision,
      eventType: SettlementGoEvent["eventType"],
      actorPersonId: string,
      actorRole: string,
      payload: Record<string, unknown>,
    ): SettlementGoEvent {
      const prior = [...this.settlementGoEvents.values()]
        .filter((event) => event.tenantId === decision.tenantId && event.decisionId === decision.id)
        .sort((a, b) => b.sequence - a.sequence)[0];
      const createdAt = now();
      const eventCore = {
        tenantId: decision.tenantId,
        decisionId: decision.id,
        sequence: (prior?.sequence ?? 0) + 1,
        eventType,
        actorPersonId,
        actorRole,
        payload,
        previousHash: prior?.eventHash,
        createdAt,
      };
      const event: SettlementGoEvent = {
        id: randomUUID(),
        ...eventCore,
        eventHash: sha256Hex(eventCore),
      };
      this.settlementGoEvents.set(event.id, event);
      return event;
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
      return this.withCommandLock(`settlement-go-execution:${input.tenantId}`, async () => {
      await this.getTenant(input.tenantId);
      const actor = this.persons.get(input.recordedBy);
      if (!actor || actor.tenantId !== input.tenantId) notFound("Person", input.recordedBy);
      for (const hash of [input.reportHash, input.sourceSnapshotHash, input.evidenceManifestHash]) {
        if (!/^[0-9a-f]{64}$/i.test(hash)) throw new ConflictError("PILOT_ACCEPTANCE_HASH_INVALID");
      }
      if ((input.report.pass === true) !== (input.verdict === "PASS")) {
        throw new ConflictError("PILOT_ACCEPTANCE_VERDICT_MISMATCH");
      }
      if (input.verdict === "PASS") assertSettlementGoPilotReport(input.report);
      const existing = [...this.pilotAcceptanceRuns.values()].find(
        (run) => run.tenantId === input.tenantId && run.cycleId === input.cycleId && run.reportHash === input.reportHash,
      );
      if (existing) return existing;
      const latestCreatedAt = [...this.pilotAcceptanceRuns.values()]
        .filter((candidate) => candidate.tenantId === input.tenantId && candidate.cycleId === input.cycleId)
        .map((candidate) => Date.parse(candidate.createdAt))
        .reduce((latest, value) => Math.max(latest, value), 0);
      const createdAt = new Date(Math.max(Date.now(), latestCreatedAt + 1)).toISOString();
      const run: PilotAcceptanceRun = {
        id: randomUUID(),
        tenantId: input.tenantId,
        cycleId: input.cycleId,
        verdict: input.verdict,
        reportHash: input.reportHash,
        sourceSnapshotHash: input.sourceSnapshotHash,
        evidenceManifestHash: input.evidenceManifestHash,
        report: structuredClone(input.report),
        inputSnapshot: structuredClone(input.inputSnapshot),
        recordedBy: input.recordedBy,
        createdAt,
      };
      this.pilotAcceptanceRuns.set(run.id, run);
      return run;
      });
    }

    async getPilotAcceptanceRun(tenantId: string, runId: string): Promise<PilotAcceptanceRun> {
      const run = this.pilotAcceptanceRuns.get(runId);
      if (!run || run.tenantId !== tenantId) notFound("PilotAcceptanceRun", runId);
      return run;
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
      return this.withCommandLock(`settlement-go-execution:${input.tenantId}`, async () => {
      await this.getTenant(input.tenantId);
      const run = await this.getPilotAcceptanceRun(input.tenantId, input.pilotAcceptanceRunId);
      if (run.verdict !== "PASS" || run.report.pass !== true) {
        throw new ConflictError("SETTLEMENT_GO_REQUIRES_PERSISTED_PILOT_PASS");
      }
      if (run.reportHash.length !== 64 || run.sourceSnapshotHash.length !== 64 || run.evidenceManifestHash.length !== 64) {
        throw new ConflictError("SETTLEMENT_GO_PILOT_EVIDENCE_INVALID");
      }
      const requester = this.persons.get(input.requestedBy);
      if (!requester || requester.tenantId !== input.tenantId) notFound("Person", input.requestedBy);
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
      const inFlight = [...this.settlementGoDecisions.values()].some(
        (decision) =>
          decision.tenantId === input.tenantId &&
          ["REQUESTED", "FINANCE_APPROVED", "MANAGEMENT_APPROVED"].includes(decision.status),
      );
      if (inFlight) throw new ConflictError("SETTLEMENT_GO_REQUEST_ALREADY_IN_PROGRESS");
      const active = await this.getActiveSettlementGo(input.tenantId);
      if (active) throw new ConflictError("SETTLEMENT_GO_ALREADY_ACTIVE");
      const timestamp = now();
      const decision: SettlementGoDecision = {
        id: randomUUID(),
        tenantId: input.tenantId,
        pilotAcceptanceRunId: run.id,
        cycleId: run.cycleId,
        reportHash: run.reportHash,
        sourceSnapshotHash: run.sourceSnapshotHash,
        evidenceManifestHash: run.evidenceManifestHash,
        legalEntityRefs,
        currencies,
        payoutScopes,
        effectiveFrom: new Date(effective).toISOString(),
        expiresAt: new Date(expiry).toISOString(),
        status: "REQUESTED",
        requestedBy: input.requestedBy,
        requestedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
        version: 1,
      };
      this.settlementGoDecisions.set(decision.id, decision);
      this.appendSettlementGoEvent(decision, "REQUESTED", input.requestedBy, "TENANT_ADMIN", {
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
        requestedAt: decision.requestedAt,
        createdAt: decision.createdAt,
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
      return this.withCommandLock(`settlement-go-execution:${input.tenantId}`, async () => {
      const decision = this.settlementGoDecisions.get(input.decisionId);
      if (!decision || decision.tenantId !== input.tenantId) notFound("SettlementGoDecision", input.decisionId);
      const approver = this.persons.get(input.approvedBy);
      if (!approver || approver.tenantId !== input.tenantId) notFound("Person", input.approvedBy);
      const priorApprovers = [
        decision.financeApprovedBy,
        decision.managementApprovedBy,
        decision.legalApprovedBy,
      ].filter((value): value is string => Boolean(value));
      if (input.approvedBy === decision.requestedBy || priorApprovers.includes(input.approvedBy)) {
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
      if (input.stage === "FINANCE") {
        decision.financeApprovedBy = input.approvedBy;
        decision.financeApprovedAt = timestamp;
        decision.status = "FINANCE_APPROVED";
      } else if (input.stage === "MANAGEMENT") {
        decision.managementApprovedBy = input.approvedBy;
        decision.managementApprovedAt = timestamp;
        decision.status = "MANAGEMENT_APPROVED";
      } else {
        decision.legalApprovedBy = input.approvedBy;
        decision.legalApprovedAt = timestamp;
        decision.status = "APPROVED";
      }
      decision.updatedAt = timestamp;
      decision.version += 1;
      this.appendSettlementGoEvent(decision, `${input.stage}_APPROVED` as SettlementGoEvent["eventType"], input.approvedBy, input.stage, {
        stage: input.stage,
        status: decision.status,
        version: decision.version,
      });
      return decision;
      });
    }

    async rejectSettlementGo(input: {
      tenantId: string;
      decisionId: string;
      stage: SettlementGoApprovalStage;
      rejectedBy: string;
      reason: string;
    }): Promise<SettlementGoDecision> {
      return this.withCommandLock(`settlement-go-execution:${input.tenantId}`, async () => {
      const decision = this.settlementGoDecisions.get(input.decisionId);
      if (!decision || decision.tenantId !== input.tenantId) notFound("SettlementGoDecision", input.decisionId);
      const actor = this.persons.get(input.rejectedBy);
      if (!actor || actor.tenantId !== input.tenantId) notFound("Person", input.rejectedBy);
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
      const approvers = [
        decision.requestedBy,
        decision.financeApprovedBy,
        decision.managementApprovedBy,
        decision.legalApprovedBy,
      ].filter((value): value is string => Boolean(value));
      if (approvers.includes(input.rejectedBy)) {
        throw new ConflictError("SETTLEMENT_GO_SEPARATION_OF_DUTIES");
      }
      const timestamp = now();
      decision.status = "REJECTED";
      decision.rejectedBy = input.rejectedBy;
      decision.rejectedAt = timestamp;
      decision.rejectedStage = input.stage;
      decision.rejectionReason = reason;
      decision.updatedAt = timestamp;
      decision.version += 1;
      this.appendSettlementGoEvent(decision, "REJECTED", input.rejectedBy, input.stage, {
        stage: input.stage,
        reason,
        version: decision.version,
      });
      return decision;
      });
    }

    async revokeSettlementGo(input: {
      tenantId: string;
      decisionId: string;
      revokedBy: string;
      reason: string;
    }): Promise<SettlementGoDecision> {
      return this.withCommandLock(`settlement-go-execution:${input.tenantId}`, async () => {
      const decision = this.settlementGoDecisions.get(input.decisionId);
      if (!decision || decision.tenantId !== input.tenantId) notFound("SettlementGoDecision", input.decisionId);
      const actor = this.persons.get(input.revokedBy);
      if (!actor || actor.tenantId !== input.tenantId) notFound("Person", input.revokedBy);
      if (decision.status !== "APPROVED") throw new ConflictError("SETTLEMENT_GO_NOT_ACTIVE");
      const reason = input.reason.trim();
      if (reason.length < 3) throw new ConflictError("SETTLEMENT_GO_REVOCATION_REASON_REQUIRED");
      const timestamp = now();
      decision.status = "REVOKED";
      decision.revokedBy = input.revokedBy;
      decision.revokedAt = timestamp;
      decision.revokeReason = reason;
      decision.updatedAt = timestamp;
      decision.version += 1;
      this.appendSettlementGoEvent(decision, "REVOKED", input.revokedBy, "ADMIN", {
        reason,
        version: decision.version,
      });
      return decision;
      });
    }

    async getActiveSettlementGo(tenantId: string): Promise<SettlementGoDecision | null> {
      const timestamp = Date.now();
      const candidates = [...this.settlementGoDecisions.values()]
        .filter((decision) =>
          decision.tenantId === tenantId &&
          decision.status === "APPROVED" &&
          Date.parse(decision.effectiveFrom) <= timestamp &&
          Date.parse(decision.expiresAt) > timestamp,
        )
        .sort((a, b) => b.legalApprovedAt!.localeCompare(a.legalApprovedAt!));
      for (const decision of candidates) {
        const run = this.pilotAcceptanceRuns.get(decision.pilotAcceptanceRunId);
        if (!run || run.tenantId !== tenantId || run.verdict !== "PASS" || run.reportHash !== decision.reportHash) continue;
        const superseding = [...this.pilotAcceptanceRuns.values()].some(
          (candidate) =>
            candidate.tenantId === tenantId &&
            candidate.cycleId === decision.cycleId &&
            candidate.createdAt > run.createdAt &&
            (
              candidate.reportHash !== decision.reportHash ||
              candidate.sourceSnapshotHash !== decision.sourceSnapshotHash ||
              candidate.evidenceManifestHash !== decision.evidenceManifestHash
            ),
        );
        if (superseding) continue;
        const events = await this.listSettlementGoEvents(tenantId, decision.id);
        const expectedTypes = ["REQUESTED", "FINANCE_APPROVED", "MANAGEMENT_APPROVED", "LEGAL_APPROVED"];
        if (
          !verifySettlementGoEventChain(events) ||
          events.length !== expectedTypes.length ||
          events.some((event, index) => event.eventType !== expectedTypes[index]) ||
          events[0]!.actorPersonId !== decision.requestedBy ||
          events[0]!.actorRole !== "TENANT_ADMIN" ||
          events[1]!.actorPersonId !== decision.financeApprovedBy ||
          events[1]!.actorRole !== "FINANCE" ||
          events[1]!.payload.stage !== "FINANCE" ||
          events[1]!.payload.status !== "FINANCE_APPROVED" ||
          events[1]!.payload.version !== 2 ||
          events[2]!.actorPersonId !== decision.managementApprovedBy ||
          events[2]!.actorRole !== "MANAGEMENT" ||
          events[2]!.payload.stage !== "MANAGEMENT" ||
          events[2]!.payload.status !== "MANAGEMENT_APPROVED" ||
          events[2]!.payload.version !== 3 ||
          events[3]!.actorPersonId !== decision.legalApprovedBy ||
          events[3]!.actorRole !== "LEGAL" ||
          events[3]!.payload.stage !== "LEGAL" ||
          events[3]!.payload.status !== "APPROVED" ||
          events[3]!.payload.version !== 4 ||
          new Set(events.map((event) => event.actorPersonId)).size !== 4 ||
          decision.version !== 4
        ) continue;
        const requestPayload = events[0]!.payload;
        // Keep the in-memory adapter semantically identical to PostgreSQL:
        // every operative authorization field must match the hashed request.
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
          requestPayload.expiresAt !== decision.expiresAt ||
          requestPayload.requestedAt !== decision.requestedAt ||
          requestPayload.createdAt !== decision.createdAt
        ) continue;
        return decision;
      }
      return null;
    }

    async withSettlementGoAuthorization<T>(
      input: {
        tenantId: string;
        payoutScope: SettlementPayoutScope;
        resolveScope: () => Promise<{
          currency: string;
          legalEntityRefs: string[];
        }>;
      },
      operation: () => Promise<T>,
    ): Promise<{ authorized: false } | { authorized: true; value: T }> {
      return this.withCommandLock(`settlement-go-execution:${input.tenantId}`, async () => {
        const decision = await this.getActiveSettlementGo(input.tenantId);
        if (!decision || !decision.payoutScopes.includes(input.payoutScope)) {
          return { authorized: false };
        }
        const actualScope = await input.resolveScope();
        const actualCurrency = typeof actualScope.currency === "string"
          ? actualScope.currency.trim().toUpperCase()
          : "";
        if (!actualCurrency || !decision.currencies.includes(actualCurrency)) {
          return { authorized: false };
        }
        const actualLegalEntityRefs = Array.isArray(actualScope.legalEntityRefs)
          ? actualScope.legalEntityRefs.map((value) =>
              typeof value === "string" ? value.trim() : "",
            )
          : [];
        // D-07 must prove legal-entity ownership for every execution. Missing,
        // empty or blank values are NO-GO, never an omitted optional check.
        if (
          actualLegalEntityRefs.length === 0 ||
          actualLegalEntityRefs.some(
            (value) => !value || !decision.legalEntityRefs.includes(value),
          )
        ) {
          return { authorized: false };
        }
        return { authorized: true, value: await operation() };
      });
    }

    async listSettlementGoDecisions(tenantId: string): Promise<SettlementGoDecision[]> {
      await this.getTenant(tenantId);
      return [...this.settlementGoDecisions.values()]
        .filter((decision) => decision.tenantId === tenantId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    async listSettlementGoEvents(tenantId: string, decisionId: string): Promise<SettlementGoEvent[]> {
      const decision = this.settlementGoDecisions.get(decisionId);
      if (!decision || decision.tenantId !== tenantId) notFound("SettlementGoDecision", decisionId);
      return [...this.settlementGoEvents.values()]
        .filter((event) => event.tenantId === tenantId && event.decisionId === decisionId)
        .sort((a, b) => a.sequence - b.sequence);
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
      if (
        [...this.subscriptionPlans.values()].some(
          (plan) => plan.code === input.code,
        )
      ) {
        throw new ConflictError(`plan code ${input.code} already exists`);
      }
      const plan: SubscriptionPlan = {
        id: randomUUID(),
        code: input.code,
        name: input.name,
        description: input.description,
        monthlyPrice: input.monthlyPrice,
        currency: input.currency,
        seatLimit: input.seatLimit,
        trialDays: input.trialDays,
        features: input.features,
        active: input.active ?? true,
        createdAt: now(),
      };
      this.subscriptionPlans.set(plan.id, plan);
      return plan;
    }
    
    async listSubscriptionPlans(
      activeOnly = false,
    ): Promise<SubscriptionPlan[]> {
      return [...this.subscriptionPlans.values()]
        .filter((plan) => (activeOnly ? plan.active : true))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
      const plan = [...this.subscriptionPlans.values()].find(
        (candidate) => candidate.code === input.planCode,
      );
      if (!plan) notFound("SubscriptionPlan", input.planCode);
      await this.getTenant(input.tenantId);
      const existing = [...this.tenantSubscriptions.values()].find(
        (subscription) => subscription.tenantId === input.tenantId,
      );
      const timestamp = now();
      const record: TenantSubscription = {
        id: existing?.id ?? randomUUID(),
        tenantId: input.tenantId,
        planId: plan.id,
        planCode: plan.code,
        planName: plan.name,
        status: input.status,
        seats: input.seats,
        currentPeriodStart: input.currentPeriodStart,
        currentPeriodEnd: input.currentPeriodEnd,
        trialEndsAt: input.trialEndsAt,
        canceledAt:
          input.status === "CANCELED" ? existing?.canceledAt ?? timestamp : undefined,
        cancelReason: input.cancelReason,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      this.tenantSubscriptions.set(record.id, record);
      return record;
    }
    
    async getTenantSubscription(
      tenantId: string,
    ): Promise<TenantSubscription | null> {
      return (
        [...this.tenantSubscriptions.values()].find(
          (subscription) => subscription.tenantId === tenantId,
        ) ?? null
      );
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
      const plan = this.subscriptionPlans.get(subscription.planId);
      const total = input.lineItems.reduce(
        (sum, item) => sum + parseDecimal(item.amount),
        0n,
      );
      const invoice: TenantInvoice = {
        id: randomUUID(),
        tenantId: input.tenantId,
        subscriptionId: subscription.id,
        number: this.nextInvoiceNumber(input.tenantId),
        status: "DRAFT",
        currency: plan?.currency ?? "CNY",
        lineItems: input.lineItems,
        totalAmount: formatInvoiceAmount(total),
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        dueDate: input.dueDate,
        createdAt: now(),
      };
      this.invoices.set(invoice.id, invoice);
      return invoice;
    }
    
    async listInvoices(tenantId: string): Promise<TenantInvoice[]> {
      return [...this.invoices.values()]
        .filter((invoice) => invoice.tenantId === tenantId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    
    async setInvoiceStatus(input: {
      invoiceId: string;
      status: TenantInvoiceStatus;
    }): Promise<TenantInvoice> {
      const invoice = this.invoices.get(input.invoiceId);
      if (!invoice) notFound("Invoice", input.invoiceId);
      const timestamp = now();
      const updated: TenantInvoice = {
        ...invoice,
        status: input.status,
        issuedAt:
          input.status === "ISSUED" ? invoice.issuedAt ?? timestamp : invoice.issuedAt,
        paidAt:
          input.status === "PAID" ? invoice.paidAt ?? timestamp : invoice.paidAt,
      };
      this.invoices.set(invoice.id, updated);
      return updated;
    }
    
    async linkPersonUser(input: {
      tenantId: string;
      personId: string;
      userId: string;
    }): Promise<PlatformPerson> {
      if (!this.tenants.has(input.tenantId)) notFound("Tenant", input.tenantId);
      const person = this.persons.get(input.personId);
      if (!person || person.tenantId !== input.tenantId) {
        notFound("Person", input.personId);
      }
      if (!this.users.has(input.userId)) notFound("User", input.userId);
      this.assertUserNotLinked(input.tenantId, input.userId, person.id);
      person.userId = input.userId;
      return person;
    }
    
    async createOrgNode(input: {
      tenantId: string;
      name: string;
      nodeType: string;
      parentId?: string;
      externalId?: string;
    }): Promise<PlatformOrgNode> {
      if (!this.tenants.has(input.tenantId)) notFound("Tenant", input.tenantId);
      const parent = input.parentId
        ? this.orgNodes.get(input.parentId)
        : undefined;
      if (input.parentId && (!parent || parent.tenantId !== input.tenantId)) {
        notFound("OrgNode", input.parentId);
      }
      const node: PlatformOrgNode = {
        id: randomUUID(),
        tenantId: input.tenantId,
        parentId: input.parentId,
        nodeType: input.nodeType,
        name: input.name,
        path: parent?.path ? `${parent.path}/${input.name}` : `/${input.name}`,
        active: true,
        externalId: input.externalId,
        createdAt: now(),
      };
      this.orgNodes.set(node.id, node);
      return node;
    }
    
    async listOrgNodes(tenantId: string): Promise<PlatformOrgNode[]> {
      if (!this.tenants.has(tenantId)) notFound("Tenant", tenantId);
      return [...this.orgNodes.values()]
        .filter((node) => node.tenantId === tenantId)
        .sort((a, b) => (a.path ?? a.name).localeCompare(b.path ?? b.name));
    }
    
    async assignPersonOrg(input: {
      tenantId: string;
      personId: string;
      orgNodeId: string;
      validFrom: string;
      validTo?: string;
      allocation?: string;
    }): Promise<PlatformOrgAssignment> {
      if (!this.tenants.has(input.tenantId)) notFound("Tenant", input.tenantId);
      const person = this.persons.get(input.personId);
      if (!person || person.tenantId !== input.tenantId) {
        notFound("Person", input.personId);
      }
      const node = this.orgNodes.get(input.orgNodeId);
      if (!node || node.tenantId !== input.tenantId) {
        notFound("OrgNode", input.orgNodeId);
      }
      if (input.validTo && input.validTo < input.validFrom) {
        throw new ConflictError("validTo must not be before validFrom");
      }
      if (input.allocation !== undefined) {
        const allocation = Number(input.allocation);
        if (!Number.isFinite(allocation) || allocation < 0 || allocation > 1) {
          throw new ConflictError("allocation must be between 0 and 1");
        }
      }
      const assignment: PlatformOrgAssignment = {
        id: randomUUID(),
        tenantId: input.tenantId,
        personId: input.personId,
        orgNodeId: input.orgNodeId,
        validFrom: input.validFrom,
        validTo: input.validTo,
        allocation: input.allocation,
        createdAt: now(),
      };
      this.orgAssignments.set(assignment.id, assignment);
      return assignment;
    }
    
    async setPersonManager(input: {
      tenantId: string;
      personId: string;
      managerPersonId: string | null;
    }): Promise<PlatformPerson> {
      if (!this.tenants.has(input.tenantId)) notFound("Tenant", input.tenantId);
      const person = this.persons.get(input.personId);
      if (!person || person.tenantId !== input.tenantId) {
        notFound("Person", input.personId);
      }
      if (input.managerPersonId === null) {
        person.managerPersonId = undefined;
        return person;
      }
      if (input.managerPersonId === input.personId) {
        throw new ConflictError("a person cannot be their own manager");
      }
      const manager = this.persons.get(input.managerPersonId);
      if (!manager || manager.tenantId !== input.tenantId) {
        notFound("Person", input.managerPersonId);
      }
      let current: PlatformPerson | undefined = manager;
      while (current?.managerPersonId) {
        if (current.managerPersonId === input.personId) {
          throw new ConflictError("manager assignment would create a cycle");
        }
        current = this.persons.get(current.managerPersonId);
      }
      person.managerPersonId = input.managerPersonId;
      return person;
    }
  };
}
