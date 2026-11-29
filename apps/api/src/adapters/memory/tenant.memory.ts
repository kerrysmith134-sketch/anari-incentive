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
  SettlementGoApproval,
  SettlementGoApprovalDecision,
  SettlementGoApprovalRole,
  SettlementGoEvent,
  SettlementGoRequest,
  SettlementGoRequestPayload,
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
    
    async createSettlementGoRequest(input: {
      tenantId: string;
      payload: SettlementGoRequestPayload;
      payloadHash: string;
      requestedBy: string;
      idempotencyKey: string;
      requestExpiresAt: string;
    }): Promise<SettlementGoRequest> {
      return this.withCommandLock(`settlement-go:${input.tenantId}`, async () => {
        const tenant = await this.getTenant(input.tenantId);
        const payloadHash = input.payloadHash.replace(/^sha256:/, "");
        if (!/^[0-9a-f]{64}$/.test(payloadHash)) {
          throw new ConflictError("SETTLEMENT_GO_PAYLOAD_HASH_INVALID");
        }
        if (payloadHash !== sha256(input.payload).replace(/^sha256:/, "")) {
          throw new ConflictError("SETTLEMENT_GO_PAYLOAD_HASH_MISMATCH");
        }
        const existing = [...this.settlementGoRequests.values()].find(
          (item) =>
            item.tenantId === input.tenantId &&
            item.idempotencyKey === input.idempotencyKey,
        );
        if (existing) {
          if (existing.payloadHash !== payloadHash) {
            throw new ConflictError(
              "SETTLEMENT_GO_IDEMPOTENCY_CONFLICT: key reused with a different payload",
            );
          }
          return this.getSettlementGoRequest(input.tenantId, existing.id);
        }
        const expiresAt = tenant.settings?.settlementGoExpiresAt;
        const grantRequestId = tenant.settings?.settlementGoRequestId;
        const hasActiveGo = tenant.settings?.settlementGo === true;
        const expiryMs =
          typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
        if (hasActiveGo && typeof grantRequestId === "string" && Number.isFinite(expiryMs) && expiryMs <= Date.now()) {
          const previous = this.settlementGoRequests.get(grantRequestId);
          if (previous?.tenantId === input.tenantId && previous.status === "ACTIVE") {
            previous.status = "EXPIRED";
            previous.version += 1;
            const expired: SettlementGoEvent = {
              id: randomUUID(),
              tenantId: input.tenantId,
              requestId: previous.id,
              eventType: "EXPIRED",
              actorId: "system",
              reason: "settlement GO validity window expired",
              eventData: { validUntil: previous.payload.validUntil },
              occurredAt: now(),
            };
            this.settlementGoEvents.set(expired.id, expired);
          }
          tenant.settings = { ...(tenant.settings ?? {}), settlementGo: false, settlementGoExpiredAt: now() };
        } else if (hasActiveGo) {
          throw new ConflictError("SETTLEMENT_GO_ALREADY_ACTIVE_OR_INVALID_EXPIRY");
        }
        for (const pending of [...this.settlementGoRequests.values()].filter(
          (item) =>
            item.tenantId === input.tenantId &&
            item.status === "PENDING" &&
            Date.parse(item.requestExpiresAt) <= Date.now(),
        )) {
          pending.status = "EXPIRED";
          pending.version += 1;
          const expired: SettlementGoEvent = {
            id: randomUUID(),
            tenantId: input.tenantId,
            requestId: pending.id,
            eventType: "EXPIRED",
            actorId: "system",
            reason: "approval window expired",
            eventData: { requestExpiresAt: pending.requestExpiresAt },
            occurredAt: now(),
          };
          this.settlementGoEvents.set(expired.id, expired);
        }
        const activeRequest = [...this.settlementGoRequests.values()].find(
          (item) => item.tenantId === input.tenantId && item.status === "ACTIVE",
        );
        if (activeRequest) {
          throw new ConflictError(`SETTLEMENT_GO_ACTIVE_REQUEST_REQUIRES_RECONCILIATION: ${activeRequest.id}`);
        }
        const pending = [...this.settlementGoRequests.values()].find(
          (item) => item.tenantId === input.tenantId && item.status === "PENDING",
        );
        if (pending) {
          throw new ConflictError(`SETTLEMENT_GO_REQUEST_PENDING: ${pending.id}`);
        }
        const requester = this.persons.get(input.requestedBy);
        if (
          !requester ||
          requester.tenantId !== input.tenantId ||
          requester.employmentStatus !== "ACTIVE"
        ) {
          notFound("Active tenant person", input.requestedBy);
        }
        const request: SettlementGoRequest = {
          id: randomUUID(),
          tenantId: input.tenantId,
          payload: structuredClone(input.payload),
          payloadHash,
          status: "PENDING",
          requestedBy: input.requestedBy,
          idempotencyKey: input.idempotencyKey,
          requestExpiresAt: input.requestExpiresAt,
          requestedAt: now(),
          version: 1,
          approvals: [],
          events: [],
        };
        this.settlementGoRequests.set(request.id, request);
        const event: SettlementGoEvent = {
          id: randomUUID(),
          tenantId: input.tenantId,
          requestId: request.id,
          eventType: "REQUESTED",
          actorId: input.requestedBy,
          eventData: {
            payloadHash,
            idempotencyKey: input.idempotencyKey,
          },
          occurredAt: now(),
        };
        this.settlementGoEvents.set(event.id, event);
        return this.getSettlementGoRequest(input.tenantId, request.id);
      });
    }

    async listSettlementGoRequests(
      tenantId: string,
    ): Promise<SettlementGoRequest[]> {
      await this.getTenant(tenantId);
      return [...this.settlementGoRequests.values()]
        .filter((item) => item.tenantId === tenantId)
        .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
        .map((item) => ({
          ...item,
          approvals: [...this.settlementGoApprovals.values()]
            .filter((approval) => approval.requestId === item.id)
            .sort((a, b) => a.decidedAt.localeCompare(b.decidedAt)),
          events: [...this.settlementGoEvents.values()]
            .filter((event) => event.requestId === item.id)
            .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)),
        }));
    }

    async getSettlementGoRequest(
      tenantId: string,
      requestId: string,
    ): Promise<SettlementGoRequest> {
      const request = this.settlementGoRequests.get(requestId);
      if (!request || request.tenantId !== tenantId) {
        notFound("SettlementGoRequest", requestId);
      }
      return {
        ...request,
        approvals: [...this.settlementGoApprovals.values()]
          .filter((approval) => approval.requestId === requestId)
          .sort((a, b) => a.decidedAt.localeCompare(b.decidedAt)),
        events: [...this.settlementGoEvents.values()]
          .filter((event) => event.requestId === requestId)
          .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)),
      };
    }

    async decideSettlementGoRequest(input: {
      tenantId: string;
      requestId: string;
      role: SettlementGoApprovalRole;
      decision: SettlementGoApprovalDecision;
      approverPersonId: string;
      payloadHash: string;
      reason: string;
      actorRoles: string[];
    }): Promise<SettlementGoRequest> {
      return this.withCommandLock(`settlement-go:${input.tenantId}`, async () => {
        const request = this.settlementGoRequests.get(input.requestId);
        if (!request || request.tenantId !== input.tenantId) {
          notFound("SettlementGoRequest", input.requestId);
        }
        if (request.status !== "PENDING") {
          throw new ConflictError(`SETTLEMENT_GO_REQUEST_NOT_PENDING: ${request.status}`);
        }
        if (Date.parse(request.requestExpiresAt) <= Date.now()) {
          request.status = "EXPIRED";
          request.version += 1;
          const expired: SettlementGoEvent = {
            id: randomUUID(),
            tenantId: input.tenantId,
            requestId: request.id,
            eventType: "EXPIRED",
            actorId: "system",
            reason: "approval window expired",
            eventData: { requestExpiresAt: request.requestExpiresAt },
            occurredAt: now(),
          };
          this.settlementGoEvents.set(expired.id, expired);
          throw new ConflictError("SETTLEMENT_GO_REQUEST_EXPIRED");
        }
        if (input.payloadHash !== request.payloadHash) {
          throw new ConflictError("SETTLEMENT_GO_PAYLOAD_HASH_MISMATCH");
        }
        if (request.requestedBy === input.approverPersonId) {
          throw new ConflictError("SEPARATION_OF_DUTIES: requester cannot approve settlement GO");
        }
        const requiredRole: Record<SettlementGoApprovalRole, string> = {
          FINANCE: "finance",
          MANAGEMENT: "manager",
          LEGAL: "legal",
        };
        if (!input.actorRoles.includes(requiredRole[input.role])) {
          throw new ConflictError(`SETTLEMENT_GO_ROLE_REQUIRED: ${requiredRole[input.role]}`);
        }
        const approver = this.persons.get(input.approverPersonId);
        if (
          !approver ||
          approver.tenantId !== input.tenantId ||
          approver.employmentStatus !== "ACTIVE"
        ) {
          notFound("Active tenant person", input.approverPersonId);
        }
        const decisions = [...this.settlementGoApprovals.values()].filter(
          (item) => item.requestId === request.id,
        );
        if (decisions.some((item) => item.role === input.role)) {
          throw new ConflictError(`SETTLEMENT_GO_ROLE_ALREADY_DECIDED: ${input.role}`);
        }
        if (decisions.some((item) => item.approverPersonId === input.approverPersonId)) {
          throw new ConflictError("SETTLEMENT_GO_APPROVER_ALREADY_USED");
        }
        const approval: SettlementGoApproval = {
          id: randomUUID(),
          tenantId: input.tenantId,
          requestId: request.id,
          role: input.role,
          decision: input.decision,
          approverPersonId: input.approverPersonId,
          payloadHash: input.payloadHash,
          reason: input.reason,
          actorRoles: [...input.actorRoles],
          decidedAt: now(),
        };
        this.settlementGoApprovals.set(approval.id, approval);
        request.version += 1;
        if (input.decision === "REJECT") {
          request.status = "REJECTED";
        }
        const decisionEvent: SettlementGoEvent = {
          id: randomUUID(),
          tenantId: input.tenantId,
          requestId: request.id,
          eventType: input.decision === "REJECT" ? "REJECTED" : "APPROVAL_RECORDED",
          actorId: input.approverPersonId,
          reason: input.reason,
          eventData: {
            role: input.role,
            decision: input.decision,
            payloadHash: input.payloadHash,
            actorRoles: input.actorRoles,
          },
          occurredAt: now(),
        };
        this.settlementGoEvents.set(decisionEvent.id, decisionEvent);
        if (input.decision === "APPROVE") {
          const approvedRoles = new Set(
            [...decisions, approval]
              .filter((item) => item.decision === "APPROVE")
              .map((item) => item.role),
          );
          if (["FINANCE", "MANAGEMENT", "LEGAL"].every((role) => approvedRoles.has(role as SettlementGoApprovalRole))) {
            const tenant = await this.getTenant(input.tenantId);
            tenant.settings = {
              ...(tenant.settings ?? {}),
              settlementGo: true,
              settlementGoRequestId: request.id,
              settlementGoScope: structuredClone(request.payload),
              settlementGoExpiresAt: request.payload.validUntil,
              settlementGoActivatedAt: now(),
              settlementGoRevokedAt: null,
              settlementGoRevocationReason: null,
            };
            request.status = "ACTIVE";
            request.activatedAt = now();
            request.version += 1;
            const activated: SettlementGoEvent = {
              id: randomUUID(),
              tenantId: input.tenantId,
              requestId: request.id,
              eventType: "ACTIVATED",
              actorId: input.approverPersonId,
              eventData: {
                payloadHash: request.payloadHash,
                validUntil: request.payload.validUntil,
              },
              occurredAt: now(),
            };
            this.settlementGoEvents.set(activated.id, activated);
          }
        }
        return this.getSettlementGoRequest(input.tenantId, request.id);
      });
    }

    async revokeSettlementGoRequest(input: {
      tenantId: string;
      requestId: string;
      revokedByActorId: string;
      reason: string;
    }): Promise<SettlementGoRequest> {
      return this.withCommandLock(`settlement-go:${input.tenantId}`, async () => {
        const request = this.settlementGoRequests.get(input.requestId);
        if (!request || request.tenantId !== input.tenantId) {
          notFound("SettlementGoRequest", input.requestId);
        }
        if (request.status !== "ACTIVE") {
          throw new ConflictError(`SETTLEMENT_GO_REQUEST_NOT_ACTIVE: ${request.status}`);
        }
        const tenant = await this.getTenant(input.tenantId);
        tenant.settings = {
          ...(tenant.settings ?? {}),
          settlementGo: false,
          settlementGoRevokedAt: now(),
          settlementGoRevocationReason: input.reason,
        };
        request.status = "REVOKED";
        request.revokedAt = now();
        request.revokedByActorId = input.revokedByActorId;
        request.revocationReason = input.reason;
        request.version += 1;
        const event: SettlementGoEvent = {
          id: randomUUID(),
          tenantId: input.tenantId,
          requestId: request.id,
          eventType: "REVOKED",
          actorId: input.revokedByActorId,
          reason: input.reason,
          eventData: { previousStatus: "ACTIVE" },
          occurredAt: now(),
        };
        this.settlementGoEvents.set(event.id, event);
        return this.getSettlementGoRequest(input.tenantId, request.id);
      });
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
