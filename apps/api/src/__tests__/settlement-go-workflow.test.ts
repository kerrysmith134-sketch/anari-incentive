import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { MemoryPlatformStore } from "../platform-store.js";
import { Store } from "../store.js";
import { requireSettlementGo } from "../http-helpers.js";

const TENANT = "tenant-go-workflow";
const REQUESTER = "00000000-0000-4000-8000-000000000101";
const FINANCE = "00000000-0000-4000-8000-000000000102";
const MANAGER = "00000000-0000-4000-8000-000000000103";
const LEGAL = "00000000-0000-4000-8000-000000000104";
const ADMIN = "00000000-0000-4000-8000-000000000105";

function setup() {
  const platformStore = new MemoryPlatformStore({
    demoTenant: {
      id: TENANT,
      name: "Settlement GO Test",
      slug: "settlement-go-test",
      settlementGo: false,
      persons: [
        { id: REQUESTER, employeeCode: "R001", displayName: "Requester" },
        { id: FINANCE, employeeCode: "F001", displayName: "Finance Approver" },
        { id: MANAGER, employeeCode: "M001", displayName: "Management Approver" },
        { id: LEGAL, employeeCode: "L001", displayName: "Legal Approver" },
        { id: ADMIN, employeeCode: "A001", displayName: "Tenant Admin" },
      ],
    },
  });
  const makeApp = (personId: string, roles: string[]) =>
    buildApp(
      () => new Store(TENANT),
      undefined,
      {
        async authenticate() {
          return {
            tenantId: TENANT,
            userId: `user-${personId}`,
            personId,
            roles,
          };
        },
      },
      platformStore,
    );
  return { platformStore, makeApp };
}

function acceptanceSummary(cycleId: string) {
  return {
    cycleId,
    generatedAt: new Date().toISOString(),
    pass: true as const,
    orderCount: 5,
    financial: {
      verdict: "PASS" as const,
      deltaMicros: "0",
      byOrder: Array.from({ length: 5 }, (_, index) => ({
        orderId: `${cycleId}-ORDER-${index + 1}`,
        declaredMicros: "100000000",
        runMicros: "100000000",
        deltaMicros: "0",
        verdict: "PASS" as const,
      })),
    },
    evidenceCoverage: { verdict: "PASS" as const, covered: 8, total: 10, rate: 0.8 },
    supplement: { verdict: "PASS" as const, samples: 8, medianMinutes: 12 },
    review: { verdict: "PASS" as const, samples: 8, medianMinutes: 60 },
    dispute: { verdict: "PASS" as const, disputed: 0, appealCases: 0, total: 8, rate: 0 },
  };
}

function requestPayload(idempotencyKey: string, rationale = "Shadow cycle accepted after independent finance and legal review.") {
  return {
    pilotCycleId: "pilot-2026-Q4-001",
    periodStart: "2026-10-01",
    periodEnd: "2026-10-31",
    legalEntityIds: ["ANARI-CN", "ANARI-HK"],
    currency: "CNY",
    sourceSnapshotHash: "a".repeat(64),
    evidenceManifestHash: "b".repeat(64),
    acceptanceReportSummary: acceptanceSummary("pilot-2026-Q4-001"),
    validUntil: new Date(Date.now() + 45 * 24 * 60 * 60 * 1000).toISOString(),
    rationale,
    idempotencyKey,
  };
}

describe("D-07 settlement GO decision workflow", () => {
  it("requires three distinct signed roles and activates GO atomically after the third approval", async () => {
    const { platformStore, makeApp } = setup();
    const requester = makeApp(REQUESTER, ["finance"]);
    const finance = makeApp(FINANCE, ["finance", "manager"]);
    const manager = makeApp(MANAGER, ["manager"]);
    const legal = makeApp(LEGAL, ["legal"]);
    const admin = makeApp(ADMIN, ["admin"]);

    const body = requestPayload("go-request-2026-001");
    const created = await requester.inject({
      method: "POST",
      url: "/api/v1/settlement-go-requests",
      payload: body,
    });
    expect(created.statusCode).toBe(201);
    const request = created.json().data;
    expect(request.status).toBe("PENDING");
    expect(request.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(request.payload.acceptanceReportHash).toMatch(/^[0-9a-f]{64}$/);
    expect(request.payload.acceptanceReportSummary).toEqual(body.acceptanceReportSummary);
    expect(request.approvals).toHaveLength(0);
    expect((await platformStore.getTenant(TENANT)).settings?.settlementGo).toBe(false);

    const replay = await requester.inject({
      method: "POST",
      url: "/api/v1/settlement-go-requests",
      payload: body,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().data.id).toBe(request.id);

    const selfApproval = await requester.inject({
      method: "POST",
      url: `/api/v1/settlement-go-requests/${request.id}/approvals`,
      payload: {
        role: "FINANCE",
        decision: "APPROVE",
        payloadHash: request.payloadHash,
        reason: "Requester attempts to approve the same request.",
      },
    });
    expect(selfApproval.statusCode).toBe(409);
    expect(selfApproval.json().error.message).toContain("SEPARATION_OF_DUTIES");

    const forgedRole = await finance.inject({
      method: "POST",
      url: `/api/v1/settlement-go-requests/${request.id}/approvals`,
      payload: {
        role: "LEGAL",
        decision: "APPROVE",
        payloadHash: request.payloadHash,
        reason: "A finance person cannot fulfil the legal approval role.",
      },
    });
    expect(forgedRole.statusCode).toBe(403);

    const financeApproval = await finance.inject({
      method: "POST",
      url: `/api/v1/settlement-go-requests/${request.id}/approvals`,
      payload: {
        role: "FINANCE",
        decision: "APPROVE",
        payloadHash: request.payloadHash,
        reason: "Finance verified the locked pilot and the source snapshot.",
      },
    });
    expect(financeApproval.statusCode).toBe(200);
    expect(financeApproval.json().data.status).toBe("PENDING");

    const duplicatePerson = await finance.inject({
      method: "POST",
      url: `/api/v1/settlement-go-requests/${request.id}/approvals`,
      payload: {
        role: "MANAGEMENT",
        decision: "APPROVE",
        payloadHash: request.payloadHash,
        reason: "Same person must not occupy a second approval seat.",
      },
    });
    expect(duplicatePerson.statusCode).toBe(409);
    expect(duplicatePerson.json().error.message).toContain("SETTLEMENT_GO_APPROVER_ALREADY_USED");

    const managementApproval = await manager.inject({
      method: "POST",
      url: `/api/v1/settlement-go-requests/${request.id}/approvals`,
      payload: {
        role: "MANAGEMENT",
        decision: "APPROVE",
        payloadHash: request.payloadHash,
        reason: "Management accepts the stated entity and currency scope.",
      },
    });
    expect(managementApproval.statusCode).toBe(200);
    expect(managementApproval.json().data.status).toBe("PENDING");

    const legalApproval = await legal.inject({
      method: "POST",
      url: `/api/v1/settlement-go-requests/${request.id}/approvals`,
      payload: {
        role: "LEGAL",
        decision: "APPROVE",
        payloadHash: request.payloadHash,
        reason: "Legal accepts the retained evidence and bounded validity.",
      },
    });
    expect(legalApproval.statusCode).toBe(200);
    expect(legalApproval.json().data.status).toBe("ACTIVE");
    expect(legalApproval.json().data.approvals).toHaveLength(3);
    expect(legalApproval.json().data.events.map((event: { eventType: string }) => event.eventType))
      .toContain("ACTIVATED");

    const tenant = await platformStore.getTenant(TENANT);
    expect(tenant.settings?.settlementGo).toBe(true);
    expect(tenant.settings?.settlementGoRequestId).toBe(request.id);
    expect(tenant.settings?.settlementGoExpiresAt).toBe(body.validUntil);
    await expect(
      requireSettlementGo({ headers: {}, authContext: { tenantId: TENANT } } as never, platformStore),
    ).resolves.toBeUndefined();

    const revoked = await admin.inject({
      method: "POST",
      url: `/api/v1/settlement-go-requests/${request.id}/revoke`,
      payload: { reason: "Pilot scope changed; revoke until a new review is complete." },
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data.status).toBe("REVOKED");
    expect((await platformStore.getTenant(TENANT)).settings?.settlementGo).toBe(false);
    await expect(
      requireSettlementGo({ headers: {}, authContext: { tenantId: TENANT } } as never, platformStore),
    ).rejects.toMatchObject({ code: "SETTLEMENT_GO_REQUIRED" });

    // A stale/corrupted mutable flag cannot reactivate a revoked decision.
    await platformStore.updateTenantSettings({
      tenantId: TENANT,
      settings: {
        settlementGo: true,
        settlementGoRequestId: request.id,
        settlementGoExpiresAt: body.validUntil,
      },
    });
    await expect(
      requireSettlementGo({ headers: {}, authContext: { tenantId: TENANT } } as never, platformStore),
    ).rejects.toMatchObject({ code: "SETTLEMENT_GO_REQUIRED" });

    // A fabricated decision ID is normalized to a GO denial, not an accidental allow.
    await platformStore.updateTenantSettings({
      tenantId: TENANT,
      settings: {
        settlementGo: true,
        settlementGoRequestId: "00000000-0000-4000-8000-000000000999",
        settlementGoExpiresAt: body.validUntil,
      },
    });
    await expect(
      requireSettlementGo({ headers: {}, authContext: { tenantId: TENANT } } as never, platformStore),
    ).rejects.toMatchObject({ code: "SETTLEMENT_GO_REQUIRED" });
  });

  it("records rejection as terminal and never enables tenant settlement", async () => {
    const { platformStore, makeApp } = setup();
    const requester = makeApp(REQUESTER, ["manager"]);
    const finance = makeApp(FINANCE, ["finance"]);
    const created = await requester.inject({
      method: "POST",
      url: "/api/v1/settlement-go-requests",
      payload: requestPayload("go-request-reject-001"),
    });
    const request = created.json().data;
    const rejected = await finance.inject({
      method: "POST",
      url: `/api/v1/settlement-go-requests/${request.id}/approvals`,
      payload: {
        role: "FINANCE",
        decision: "REJECT",
        payloadHash: request.payloadHash,
        reason: "Finance found an unresolved order-level gross profit variance.",
      },
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().data.status).toBe("REJECTED");
    expect((await platformStore.getTenant(TENANT)).settings?.settlementGo).toBe(false);
  });

  it("rejects incomplete, stale, or inconsistent pilot acceptance summaries", async () => {
    const { makeApp } = setup();
    const requester = makeApp(REQUESTER, ["manager"]);
    const invalidCases = [
      (body: ReturnType<typeof requestPayload>) => {
        body.acceptanceReportSummary.financial.byOrder[0]!.deltaMicros = "1";
      },
      (body: ReturnType<typeof requestPayload>) => {
        body.acceptanceReportSummary.evidenceCoverage.rate = 0.69;
      },
      (body: ReturnType<typeof requestPayload>) => {
        body.acceptanceReportSummary.supplement.medianMinutes = 31;
      },
      (body: ReturnType<typeof requestPayload>) => {
        body.acceptanceReportSummary.review.medianMinutes = 121;
      },
      (body: ReturnType<typeof requestPayload>) => {
        body.acceptanceReportSummary.dispute.disputed = 1;
        body.acceptanceReportSummary.dispute.rate = 0.125;
      },
      (body: ReturnType<typeof requestPayload>) => {
        body.acceptanceReportSummary.generatedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      },
      (body: ReturnType<typeof requestPayload>) => {
        body.acceptanceReportSummary.cycleId = "different-pilot-cycle";
      },
      (body: ReturnType<typeof requestPayload>) => {
        body.acceptanceReportSummary.financial.byOrder[1]!.orderId =
          body.acceptanceReportSummary.financial.byOrder[0]!.orderId;
      },
    ];
    for (const [index, mutate] of invalidCases.entries()) {
      const body = requestPayload(`go-summary-invalid-${index}`);
      mutate(body);
      const response = await requester.inject({
        method: "POST",
        url: "/api/v1/settlement-go-requests",
        payload: body,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("SETTLEMENT_GO_INVALID");
    }
  });

  it("requires a future expiry of at most 90 days and a valid period range", async () => {
    const { makeApp } = setup();
    const requester = makeApp(REQUESTER, ["manager"]);
    const invalidExpiry = requestPayload("go-request-invalid-expiry");
    invalidExpiry.validUntil = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
    const expiryResponse = await requester.inject({
      method: "POST",
      url: "/api/v1/settlement-go-requests",
      payload: invalidExpiry,
    });
    expect(expiryResponse.statusCode).toBe(400);

    const invalidPeriod = requestPayload("go-request-invalid-period");
    invalidPeriod.periodStart = "2026-11-01";
    invalidPeriod.periodEnd = "2026-10-01";
    const periodResponse = await requester.inject({
      method: "POST",
      url: "/api/v1/settlement-go-requests",
      payload: invalidPeriod,
    });
    expect(periodResponse.statusCode).toBe(400);
  });
});
