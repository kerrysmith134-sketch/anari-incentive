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
import type { PgPlatformStoreBase, PgPlatformStoreBaseShape } from "./base.postgres.js";

function mapSettlementGoRequest(
  row: QueryResultRow,
  approvals: SettlementGoApproval[],
  events: SettlementGoEvent[],
): SettlementGoRequest {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    payload: (row.payload ?? {}) as SettlementGoRequestPayload,
    payloadHash: row.payload_hash,
    status: row.status,
    requestedBy: row.requested_by,
    idempotencyKey: row.idempotency_key,
    requestExpiresAt: iso(row.request_expires_at) ?? new Date(row.request_expires_at).toISOString(),
    requestedAt: iso(row.requested_at) ?? new Date(row.requested_at).toISOString(),
    activatedAt: iso(row.activated_at),
    revokedAt: iso(row.revoked_at),
    revokedByActorId: row.revoked_by_actor_id ?? undefined,
    revocationReason: row.revocation_reason ?? undefined,
    version: Number(row.version ?? 1),
    approvals,
    events,
  };
}

function mapSettlementGoApproval(row: QueryResultRow): SettlementGoApproval {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    requestId: row.request_id,
    role: row.approver_role,
    decision: row.decision,
    approverPersonId: row.approver_person_id,
    payloadHash: row.payload_hash,
    reason: row.reason,
    actorRoles: row.actor_roles ?? [],
    decidedAt: iso(row.decided_at) ?? new Date(row.decided_at).toISOString(),
  };
}

function mapSettlementGoEvent(row: QueryResultRow): SettlementGoEvent {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    requestId: row.request_id,
    eventType: row.event_type,
    actorId: row.actor_id,
    reason: row.reason ?? undefined,
    eventData: row.event_data ?? {},
    occurredAt: iso(row.occurred_at) ?? new Date(row.occurred_at).toISOString(),
  };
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
    
    async createSettlementGoRequest(input: {
      tenantId: string;
      payload: SettlementGoRequestPayload;
      payloadHash: string;
      requestedBy: string;
      idempotencyKey: string;
      requestExpiresAt: string;
    }): Promise<SettlementGoRequest> {
      const payloadHash = input.payloadHash.replace(/^sha256:/, "");
      if (!/^[0-9a-f]{64}$/.test(payloadHash)) {
        throw new ConflictError("SETTLEMENT_GO_PAYLOAD_HASH_INVALID");
      }
      if (payloadHash !== sha256(input.payload).replace(/^sha256:/, "")) {
        throw new ConflictError("SETTLEMENT_GO_PAYLOAD_HASH_MISMATCH");
      }
      return this.transactionFor(input.tenantId, async (client) => {
        const { rows: tenantRows } = await client.query(
          "SELECT settings FROM tenants WHERE id=$1 FOR UPDATE",
          [input.tenantId],
        );
        if (!tenantRows[0]) notFound("Tenant", input.tenantId);
        const settings = (tenantRows[0].settings ?? {}) as Record<string, unknown>;
        const { rows: existingRows } = await client.query(
          "SELECT * FROM settlement_go_requests WHERE tenant_id=$1 AND idempotency_key=$2",
          [input.tenantId, input.idempotencyKey],
        );
        if (existingRows[0]) {
          if (existingRows[0].payload_hash !== payloadHash) {
            throw new ConflictError(
              "SETTLEMENT_GO_IDEMPOTENCY_CONFLICT: key reused with a different payload",
            );
          }
          return this.loadSettlementGoRequest(client, input.tenantId, existingRows[0].id);
        }
        const goExpiresAt = settings.settlementGoExpiresAt;
        const grantRequestId = settings.settlementGoRequestId;
        const expiryMs = typeof goExpiresAt === "string" ? Date.parse(goExpiresAt) : Number.NaN;
        if (settings.settlementGo === true) {
          if (
            typeof grantRequestId !== "string" ||
            !Number.isFinite(expiryMs) ||
            expiryMs > Date.now()
          ) {
            throw new ConflictError("SETTLEMENT_GO_ALREADY_ACTIVE_OR_INVALID_EXPIRY");
          }
          const { rows: expiredGrant } = await client.query(
            "SELECT id, payload FROM settlement_go_requests WHERE tenant_id=$1 AND id=$2 AND status='ACTIVE' FOR UPDATE",
            [input.tenantId, grantRequestId],
          );
          if (!expiredGrant[0]) {
            throw new ConflictError("SETTLEMENT_GO_ACTIVE_REQUEST_REQUIRES_RECONCILIATION");
          }
          await client.query(
            `INSERT INTO settlement_go_events
              (id, tenant_id, request_id, event_type, actor_id, reason, event_data)
             VALUES ($1,$2,$3,'EXPIRED','system','settlement GO validity window expired',$4::jsonb)`,
            [
              randomUUID(),
              input.tenantId,
              grantRequestId,
              { validUntil: expiredGrant[0].payload?.validUntil },
            ],
          );
          await client.query(
            `UPDATE tenants SET settings = COALESCE(settings, '{}'::jsonb) ||
               jsonb_build_object('settlementGo', false, 'settlementGoExpiredAt', now()::text)
             WHERE id=$1`,
            [input.tenantId],
          );
          await client.query(
            "UPDATE settlement_go_requests SET status='EXPIRED', version=version+1 WHERE tenant_id=$1 AND id=$2",
            [input.tenantId, grantRequestId],
          );
        }
        const { rows: expiredPendingRows } = await client.query(
          `SELECT id, request_expires_at
             FROM settlement_go_requests
            WHERE tenant_id=$1 AND status='PENDING' AND request_expires_at <= now()
            FOR UPDATE`,
          [input.tenantId],
        );
        for (const expired of expiredPendingRows) {
          await client.query(
            `INSERT INTO settlement_go_events
              (id, tenant_id, request_id, event_type, actor_id, reason, event_data)
             VALUES ($1,$2,$3,'EXPIRED','system','approval window expired',$4::jsonb)`,
            [
              randomUUID(),
              input.tenantId,
              expired.id,
              { requestExpiresAt: expired.request_expires_at },
            ],
          );
          await client.query(
            `UPDATE settlement_go_requests SET status='EXPIRED', version=version+1
              WHERE tenant_id=$1 AND id=$2`,
            [input.tenantId, expired.id],
          );
        }
        const { rows: activeRows } = await client.query(
          "SELECT id FROM settlement_go_requests WHERE tenant_id=$1 AND status='ACTIVE' LIMIT 1",
          [input.tenantId],
        );
        if (activeRows[0]) {
          throw new ConflictError(`SETTLEMENT_GO_ACTIVE_REQUEST_REQUIRES_RECONCILIATION: ${activeRows[0].id}`);
        }
        const { rows: pendingRows } = await client.query(
          "SELECT id FROM settlement_go_requests WHERE tenant_id=$1 AND status='PENDING' LIMIT 1",
          [input.tenantId],
        );
        if (pendingRows[0]) {
          throw new ConflictError(`SETTLEMENT_GO_REQUEST_PENDING: ${pendingRows[0].id}`);
        }
        const { rows: people } = await client.query(
          "SELECT id FROM people WHERE tenant_id=$1 AND id=$2 AND employment_status='ACTIVE'",
          [input.tenantId, input.requestedBy],
        );
        if (!people[0]) notFound("Active tenant person", input.requestedBy);
        const { rows } = await client.query(
          `INSERT INTO settlement_go_requests
            (id, tenant_id, payload, payload_hash, status, requested_by,
             idempotency_key, request_expires_at)
           VALUES ($1,$2,$3::jsonb,$4,'PENDING',$5,$6,$7)
           RETURNING *`,
          [
            randomUUID(),
            input.tenantId,
            input.payload,
            payloadHash,
            input.requestedBy,
            input.idempotencyKey,
            input.requestExpiresAt,
          ],
        );
        const request = rows[0];
        await client.query(
          `INSERT INTO settlement_go_events
            (id, tenant_id, request_id, event_type, actor_id, event_data)
           VALUES ($1,$2,$3,'REQUESTED',$4,$5::jsonb)`,
          [
            randomUUID(),
            input.tenantId,
            request.id,
            input.requestedBy,
            { payloadHash, idempotencyKey: input.idempotencyKey },
          ],
        );
        return this.loadSettlementGoRequest(client, input.tenantId, request.id);
      });
    }

    async listSettlementGoRequests(
      tenantId: string,
    ): Promise<SettlementGoRequest[]> {
      return this.transactionFor(tenantId, async (client) => {
        const { rows } = await client.query(
          "SELECT * FROM settlement_go_requests WHERE tenant_id=$1 ORDER BY requested_at DESC",
          [tenantId],
        );
        const result: SettlementGoRequest[] = [];
        for (const row of rows) {
          result.push(await this.loadSettlementGoRequest(client, tenantId, row.id));
        }
        return result;
      });
    }

    async getSettlementGoRequest(
      tenantId: string,
      requestId: string,
    ): Promise<SettlementGoRequest> {
      return this.transactionFor(tenantId, (client) =>
        this.loadSettlementGoRequest(client, tenantId, requestId),
      );
    }

    private async loadSettlementGoRequest(
      client: PoolClient,
      tenantId: string,
      requestId: string,
    ): Promise<SettlementGoRequest> {
      const { rows } = await client.query(
        "SELECT * FROM settlement_go_requests WHERE tenant_id=$1 AND id=$2",
        [tenantId, requestId],
      );
      if (!rows[0]) notFound("SettlementGoRequest", requestId);
      const [approvalRows, eventRows] = await Promise.all([
        client.query(
          "SELECT * FROM settlement_go_approvals WHERE tenant_id=$1 AND request_id=$2 ORDER BY decided_at",
          [tenantId, requestId],
        ),
        client.query(
          "SELECT * FROM settlement_go_events WHERE tenant_id=$1 AND request_id=$2 ORDER BY occurred_at",
          [tenantId, requestId],
        ),
      ]);
      return mapSettlementGoRequest(
        rows[0],
        approvalRows.rows.map(mapSettlementGoApproval),
        eventRows.rows.map(mapSettlementGoEvent),
      );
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
      return this.transactionFor(input.tenantId, async (client) => {
        const { rows } = await client.query(
          "SELECT * FROM settlement_go_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [input.tenantId, input.requestId],
        );
        if (!rows[0]) notFound("SettlementGoRequest", input.requestId);
        const request = rows[0];
        if (request.status !== "PENDING") {
          throw new ConflictError(`SETTLEMENT_GO_REQUEST_NOT_PENDING: ${request.status}`);
        }
        if (new Date(request.request_expires_at).getTime() <= Date.now()) {
          await client.query(
            `INSERT INTO settlement_go_events
              (id, tenant_id, request_id, event_type, actor_id, reason, event_data)
             VALUES ($1,$2,$3,'EXPIRED','system','approval window expired',$4::jsonb)`,
            [randomUUID(), input.tenantId, input.requestId, { requestExpiresAt: request.request_expires_at }],
          );
          await client.query(
            "UPDATE settlement_go_requests SET status='EXPIRED', version=version+1 WHERE tenant_id=$1 AND id=$2",
            [input.tenantId, input.requestId],
          );
          return this.loadSettlementGoRequest(client, input.tenantId, input.requestId);
        }
        if (input.payloadHash !== request.payload_hash) {
          throw new ConflictError("SETTLEMENT_GO_PAYLOAD_HASH_MISMATCH");
        }
        if (request.requested_by === input.approverPersonId) {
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
        const { rows: people } = await client.query(
          "SELECT id FROM people WHERE tenant_id=$1 AND id=$2 AND employment_status='ACTIVE'",
          [input.tenantId, input.approverPersonId],
        );
        if (!people[0]) notFound("Active tenant person", input.approverPersonId);
        const { rows: prior } = await client.query(
          "SELECT approver_role, approver_person_id FROM settlement_go_approvals WHERE tenant_id=$1 AND request_id=$2",
          [input.tenantId, input.requestId],
        );
        if (prior.some((item) => item.approver_role === input.role)) {
          throw new ConflictError(`SETTLEMENT_GO_ROLE_ALREADY_DECIDED: ${input.role}`);
        }
        if (prior.some((item) => item.approver_person_id === input.approverPersonId)) {
          throw new ConflictError("SETTLEMENT_GO_APPROVER_ALREADY_USED");
        }
        await client.query(
          `INSERT INTO settlement_go_approvals
            (id, tenant_id, request_id, approver_role, decision,
             approver_person_id, payload_hash, reason, actor_roles)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
          [
            randomUUID(),
            input.tenantId,
            input.requestId,
            input.role,
            input.decision,
            input.approverPersonId,
            input.payloadHash,
            input.reason,
            JSON.stringify(input.actorRoles),
          ],
        );
        const eventType = input.decision === "REJECT" ? "REJECTED" : "APPROVAL_RECORDED";
        await client.query(
          `INSERT INTO settlement_go_events
            (id, tenant_id, request_id, event_type, actor_id, reason, event_data)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
          [
            randomUUID(),
            input.tenantId,
            input.requestId,
            eventType,
            input.approverPersonId,
            input.reason,
            { role: input.role, decision: input.decision, payloadHash: input.payloadHash, actorRoles: input.actorRoles },
          ],
        );
        if (input.decision === "REJECT") {
          await client.query(
            "UPDATE settlement_go_requests SET status='REJECTED', version=version+1 WHERE tenant_id=$1 AND id=$2",
            [input.tenantId, input.requestId],
          );
        } else {
          // Match the memory adapter: every approval increments the request
          // version, and the final activation is a second state transition.
          await client.query(
            "UPDATE settlement_go_requests SET version=version+1 WHERE tenant_id=$1 AND id=$2",
            [input.tenantId, input.requestId],
          );
          const { rows: approved } = await client.query(
            `SELECT approver_role FROM settlement_go_approvals
              WHERE tenant_id=$1 AND request_id=$2 AND decision='APPROVE'`,
            [input.tenantId, input.requestId],
          );
          const approvedRoles = new Set(approved.map((item) => item.approver_role));
          if (["FINANCE", "MANAGEMENT", "LEGAL"].every((role) => approvedRoles.has(role))) {
            const payload = request.payload as SettlementGoRequestPayload;
            await client.query(
              `UPDATE tenants
                  SET settings = COALESCE(settings, '{}'::jsonb) ||
                    jsonb_build_object(
                      'settlementGo', true,
                      'settlementGoRequestId', $2::text,
                      'settlementGoScope', $3::jsonb,
                      'settlementGoExpiresAt', $4::text,
                      'settlementGoActivatedAt', now()::text,
                      'settlementGoRevokedAt', null,
                      'settlementGoRevocationReason', null
                    ),
                    updated_at=now()
                WHERE id=$1`,
              [input.tenantId, input.requestId, payload, payload.validUntil],
            );
            await client.query(
              `INSERT INTO settlement_go_events
                (id, tenant_id, request_id, event_type, actor_id, event_data)
               VALUES ($1,$2,$3,'ACTIVATED',$4,$5::jsonb)`,
              [
                randomUUID(),
                input.tenantId,
                input.requestId,
                input.approverPersonId,
                { payloadHash: request.payload_hash, validUntil: payload.validUntil },
              ],
            );
            await client.query(
              "UPDATE settlement_go_requests SET status='ACTIVE', activated_at=now(), version=version+1 WHERE tenant_id=$1 AND id=$2",
              [input.tenantId, input.requestId],
            );
          }
        }
        return this.loadSettlementGoRequest(client, input.tenantId, input.requestId);
      });
    }

    async revokeSettlementGoRequest(input: {
      tenantId: string;
      requestId: string;
      revokedByActorId: string;
      reason: string;
    }): Promise<SettlementGoRequest> {
      return this.transactionFor(input.tenantId, async (client) => {
        const { rows } = await client.query(
          "SELECT * FROM settlement_go_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [input.tenantId, input.requestId],
        );
        if (!rows[0]) notFound("SettlementGoRequest", input.requestId);
        if (rows[0].status !== "ACTIVE") {
          throw new ConflictError(`SETTLEMENT_GO_REQUEST_NOT_ACTIVE: ${rows[0].status}`);
        }
        await client.query(
          `UPDATE tenants
              SET settings = COALESCE(settings, '{}'::jsonb) ||
                jsonb_build_object(
                  'settlementGo', false,
                  'settlementGoRevokedAt', now()::text,
                  'settlementGoRevocationReason', $2::text
                ),
                updated_at=now()
            WHERE id=$1`,
          [input.tenantId, input.reason],
        );
        await client.query(
          `INSERT INTO settlement_go_events
            (id, tenant_id, request_id, event_type, actor_id, reason, event_data)
           VALUES ($1,$2,$3,'REVOKED',$4,$5,$6::jsonb)`,
          [randomUUID(), input.tenantId, input.requestId, input.revokedByActorId, input.reason, { previousStatus: "ACTIVE" }],
        );
        await client.query(
          `UPDATE settlement_go_requests
              SET status='REVOKED', revoked_at=now(), revoked_by_actor_id=$3,
                  revocation_reason=$4, version=version+1
            WHERE tenant_id=$1 AND id=$2`,
          [input.tenantId, input.requestId, input.revokedByActorId, input.reason],
        );
        return this.loadSettlementGoRequest(client, input.tenantId, input.requestId);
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
