/** D-07: tenant-scoped, three-role formal settlement GO decision workflow. */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { ForbiddenError } from "@anari/auth";
import type { PlatformStore } from "../../platform-store.js";
import {
  createSettlementGoRequestSchema,
  decideSettlementGoRequestSchema,
  revokeSettlementGoRequestSchema,
} from "@anari/contracts";
import { sha256 } from "@anari/policy-dsl";
import { ConflictError, NotFoundError } from "../../store.js";
import {
  data,
  idOf,
  ownPersonId,
  parse,
  requireTenantAdmin,
  tenantOf,
} from "../../http-helpers.js";

const APPROVER_ROLE: Record<"FINANCE" | "MANAGEMENT" | "LEGAL", string> = {
  FINANCE: "finance",
  MANAGEMENT: "manager",
  LEGAL: "legal",
};

function trustedRoles(request: Parameters<typeof ownPersonId>[0]): string[] {
  return request.authContext?.roles ?? [];
}

class SettlementGoValidationError extends Error {
  readonly statusCode = 400;
  readonly code = "SETTLEMENT_GO_INVALID";
}

export function registerSettlementGoRoutes(deps: {
  platformStore: PlatformStore;
  countEvent: (event: string) => void;
}): FastifyPluginAsync {
  const { platformStore, countEvent } = deps;
  return async (app: FastifyInstance) => {
    app.post("/api/v1/settlement-go-requests", async (request, reply) => {
      const roles = trustedRoles(request);
      if (!["admin", "finance", "manager"].some((role) => roles.includes(role))) {
        throw new ForbiddenError("settlement GO request requires a tenant manager or finance user");
      }
      const requesterPersonId = ownPersonId(request);
      if (!requesterPersonId) {
        throw new ForbiddenError("settlement GO requests require an authenticated tenant person");
      }
      const body = parse(createSettlementGoRequestSchema, request.body);
      const nowMs = Date.now();
      const validUntilMs = Date.parse(body.validUntil);
      const minValidityMs = 14 * 24 * 60 * 60 * 1000;
      const maxValidityMs = 90 * 24 * 60 * 60 * 1000;
      if (
        !Number.isFinite(validUntilMs) ||
        validUntilMs < nowMs + minValidityMs ||
        validUntilMs > nowMs + maxValidityMs
      ) {
        throw new SettlementGoValidationError("validUntil must be between 14 and 90 days from now");
      }
      const validDate = (value: string): boolean => {
        const parsed = new Date(`${value}T00:00:00.000Z`);
        return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
      };
      if (
        !validDate(body.periodStart) ||
        !validDate(body.periodEnd) ||
        body.periodEnd < body.periodStart
      ) {
        throw new SettlementGoValidationError("period dates are invalid or reversed");
      }
      const summary = body.acceptanceReportSummary;
      const summaryAgeMs = nowMs - Date.parse(summary.generatedAt);
      const ratioMatches = (actual: number, numerator: number, denominator: number) =>
        Math.abs(actual - numerator / denominator) <= 0.000001;
      if (
        summary.cycleId !== body.pilotCycleId ||
        !Number.isFinite(Date.parse(summary.generatedAt)) ||
        summaryAgeMs < -60_000 ||
        summaryAgeMs > 7 * 24 * 60 * 60 * 1000 ||
        summary.orderCount !== summary.financial.byOrder.length ||
        summary.financial.deltaMicros !== "0" ||
        summary.financial.byOrder.some((order) =>
          order.deltaMicros !== "0" || order.declaredMicros !== order.runMicros
        ) ||
        new Set(summary.financial.byOrder.map((order) => order.orderId)).size !== summary.orderCount ||
        summary.evidenceCoverage.covered > summary.evidenceCoverage.total ||
        summary.evidenceCoverage.rate < 0.7 ||
        !ratioMatches(summary.evidenceCoverage.rate, summary.evidenceCoverage.covered, summary.evidenceCoverage.total) ||
        summary.supplement.medianMinutes > 30 ||
        summary.review.medianMinutes > 120 ||
        summary.dispute.disputed > summary.dispute.total ||
        summary.dispute.rate >= 0.1 ||
        !ratioMatches(summary.dispute.rate, summary.dispute.disputed, summary.dispute.total)
      ) {
        throw new SettlementGoValidationError(
          "acceptance report must be recent, match the pilot cycle, contain 5-10 uniquely reconciled orders, and show all five overall gates PASS",
        );
      }
      const acceptanceReportHash = sha256(summary).replace(/^sha256:/, "");
      const tenantId = tenantOf(request);
      const persons = await platformStore.listPersons(tenantId);
      const requester = persons.find((person) => person.id === requesterPersonId);
      if (!requester || requester.employmentStatus !== "ACTIVE") {
        throw new NotFoundError(`Active tenant person ${requesterPersonId} not found`);
      }
      const payload = {
        scopeMode: "TENANT_WIDE" as const,
        pilotCycleId: body.pilotCycleId,
        periodStart: body.periodStart,
        periodEnd: body.periodEnd,
        legalEntityIds: body.legalEntityIds,
        currency: body.currency,
        sourceSnapshotHash: body.sourceSnapshotHash,
        evidenceManifestHash: body.evidenceManifestHash,
        acceptanceReportHash,
        acceptanceReportSummary: summary,
        validUntil: body.validUntil,
        rationale: body.rationale,
      };
      const created = await platformStore.createSettlementGoRequest({
        tenantId,
        payload,
        payloadHash: sha256(payload).replace(/^sha256:/, ""),
        requestedBy: requesterPersonId,
        idempotencyKey: body.idempotencyKey,
        requestExpiresAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      });
      countEvent("settlement_go_requested");
      return reply.status(201).send(data(created, request));
    });

    app.get("/api/v1/settlement-go-requests", async (request) => {
      const roles = trustedRoles(request);
      if (!["admin", "finance", "manager", "legal"].some((role) => roles.includes(role))) {
        throw new ForbiddenError("settlement GO request visibility requires an authorized tenant role");
      }
      return data(await platformStore.listSettlementGoRequests(tenantOf(request)), request);
    });

    app.get("/api/v1/settlement-go-requests/:id", async (request) => {
      const roles = trustedRoles(request);
      if (!["admin", "finance", "manager", "legal"].some((role) => roles.includes(role))) {
        throw new ForbiddenError("settlement GO request visibility requires an authorized tenant role");
      }
      return data(
        await platformStore.getSettlementGoRequest(tenantOf(request), idOf(request)),
        request,
      );
    });

    app.post("/api/v1/settlement-go-requests/:id/approvals", async (request) => {
      const body = parse(decideSettlementGoRequestSchema, request.body);
      const requiredRole = APPROVER_ROLE[body.role];
      const roles = trustedRoles(request);
      if (!roles.includes(requiredRole)) {
        throw new ForbiddenError(`settlement GO approval requires the ${requiredRole} role`);
      }
      const approverPersonId = ownPersonId(request);
      if (!approverPersonId) {
        throw new ForbiddenError("settlement GO approval requires an authenticated tenant person");
      }
      const tenantId = tenantOf(request);
      const persons = await platformStore.listPersons(tenantId);
      const approver = persons.find((person) => person.id === approverPersonId);
      if (!approver || approver.employmentStatus !== "ACTIVE") {
        throw new NotFoundError(`Active tenant person ${approverPersonId} not found`);
      }
      const decided = await platformStore.decideSettlementGoRequest({
        tenantId,
        requestId: idOf(request),
        role: body.role,
        decision: body.decision,
        approverPersonId,
        payloadHash: body.payloadHash,
        reason: body.reason,
        actorRoles: roles,
      });
      if (decided.status === "EXPIRED") {
        throw new ConflictError("SETTLEMENT_GO_REQUEST_EXPIRED");
      }
      countEvent(body.decision === "APPROVE" ? "settlement_go_approval_recorded" : "settlement_go_rejected");
      if (decided.status === "ACTIVE") countEvent("settlement_go_activated");
      return data(decided, request);
    });

    app.post("/api/v1/settlement-go-requests/:id/revoke", async (request) => {
      const tenantId = tenantOf(request);
      requireTenantAdmin(request, tenantId);
      const actorId = ownPersonId(request) ?? request.authContext?.userId;
      if (!actorId) throw new ForbiddenError("revocation requires an authenticated actor identity");
      const body = parse(revokeSettlementGoRequestSchema, request.body);
      const revoked = await platformStore.revokeSettlementGoRequest({
        tenantId,
        requestId: idOf(request),
        revokedByActorId: actorId,
        reason: body.reason,
      });
      countEvent("settlement_go_revoked");
      return data(revoked, request);
    });
  };
}
