/**
 * D-07: formal settlement GO requires a persisted PASS snapshot and
 * independent finance -> management -> legal approvals with explicit scope.
 */
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { MemoryPlatformStore } from "../platform-store.js";
import { Store } from "../store.js";
import { requireSettlementGo } from "../http-helpers.js";

const CYCLE_ID = "00000000-0000-4000-8000-000000000020";

function sha256Hex(value: unknown): string {
  return sha256(value).replace(/^sha256:/, "");
}

const acceptedReport = {
  acceptanceContractVersion: "NPV2-009-D07-v1",
  pass: true,
  financial: {
    verdict: "PASS",
    deltaMicros: "0",
    byOrder: [{ orderId: "SO-001", verdict: "PASS", deltaMicros: "0" }],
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

async function setup() {
  const platformStore = new MemoryPlatformStore();
  const tenant = await platformStore.createTenant({
    name: "Shadow tenant",
    slug: `shadow-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  });
  await platformStore.updateTenantSettings({
    tenantId: tenant.id,
    settings: { modules: ["PAYROLL", "STRATEGIC_POOL"] },
  });
  const people = {
    requester: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E001",
      displayName: "Tenant requester",
    }),
    finance: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E002",
      displayName: "Finance reviewer",
    }),
    management: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E003",
      displayName: "Management reviewer",
    }),
    legal: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E004",
      displayName: "Legal reviewer",
    }),
    revoker: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E005",
      displayName: "Independent revoker",
    }),
  };

  let currentActor = {
    personId: people.requester.id,
    roles: ["admin"],
  };
  const setActor = (personId: string, roles: string[]) => {
    currentActor = { personId, roles };
  };
  const appStore = new Store(tenant.id);
  const app = buildApp(
    () => appStore,
    undefined,
    {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: currentActor.personId,
          roles: currentActor.roles,
          personId: currentActor.personId,
        };
      },
    },
    platformStore,
  );
  return { app, platformStore, tenant, people, setActor };
}

async function persistPassingPilotRun(
  platformStore: MemoryPlatformStore,
  tenantId: string,
  recordedBy: string,
) {
  return platformStore.recordPilotAcceptanceRun({
    tenantId,
    cycleId: CYCLE_ID,
    verdict: "PASS",
    reportHash: "a".repeat(64),
    sourceSnapshotHash: "b".repeat(64),
    evidenceManifestHash: "c".repeat(64),
    report: acceptedReport,
    inputSnapshot: {
      cycleId: CYCLE_ID,
      facts: [{ id: "fact-1", orderId: "SO-001", amount: "100.00" }],
    },
    recordedBy,
  });
}

async function requestGo(
  app: Awaited<ReturnType<typeof setup>>["app"],
  tenantId: string,
  pilotAcceptanceRunId: string,
  payoutScopes = ["PAYROLL", "INCENTIVE_AWARD", "SETTLEMENT_BATCH", "STRATEGIC_POOL", "BOUNTY"],
) {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/platform/tenants/${tenantId}/settlement-go`,
    payload: {
      pilotAcceptanceRunId,
      legalEntityRefs: ["ANARI_CN"],
      currencies: ["CNY"],
      payoutScopes,
      effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    },
  });
  return response;
}

describe("D-07 auditable settlement GO", () => {
  it("tenant settings cannot self-grant GO; internal settlement draft creation remains available", async () => {
    const { app, platformStore, tenant } = await setup();
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { settlementGo: true },
    });

    await expect(
      requireSettlementGo(
        { authContext: { tenantId: tenant.id } } as never,
        platformStore,
        "PAYROLL",
        { currency: "CNY" },
      ),
    ).rejects.toThrow("SETTLEMENT_GO_REQUIRED");

    // Draft preparation is not a disbursement and does not require a GO.
    const batch = await app.inject({
      method: "POST",
      url: "/api/v1/settlement-batches",
      payload: {
        cycleId: CYCLE_ID,
        batchNo: `SHADOW-${Date.now()}`,
        kind: "STANDARD",
        currency: "CNY",
      },
    });
    expect(batch.json().error?.code).not.toBe("SETTLEMENT_GO_REQUIRED");
  });

  it("requires a complete persisted PASS pilot report before a GO request can be created", async () => {
    const { platformStore, tenant, people } = await setup();
    await expect(
      platformStore.recordPilotAcceptanceRun({
        tenantId: tenant.id,
        cycleId: CYCLE_ID,
        verdict: "PASS",
        reportHash: "d".repeat(64),
        sourceSnapshotHash: "e".repeat(64),
        evidenceManifestHash: "f".repeat(64),
        report: { pass: true, financial: { verdict: "PASS" } },
        inputSnapshot: {},
        recordedBy: people.requester.id,
      }),
    ).rejects.toThrow("SETTLEMENT_GO_PILOT_ACCEPTANCE_CONTRACT_REQUIRED");

    const failed = await platformStore.recordPilotAcceptanceRun({
      tenantId: tenant.id,
      cycleId: CYCLE_ID,
      verdict: "FAIL",
      reportHash: "1".repeat(64),
      sourceSnapshotHash: "2".repeat(64),
      evidenceManifestHash: "3".repeat(64),
      report: { pass: false },
      inputSnapshot: {},
      recordedBy: people.requester.id,
    });
    await expect(
      platformStore.createSettlementGoRequest({
        tenantId: tenant.id,
        pilotAcceptanceRunId: failed.id,
        legalEntityRefs: ["ANARI_CN"],
        currencies: ["CNY"],
        payoutScopes: ["PAYROLL"],
        effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        requestedBy: people.requester.id,
      }),
    ).rejects.toThrow("SETTLEMENT_GO_REQUIRES_PERSISTED_PILOT_PASS");
  });

  it("only independent finance, management and legal approvals activate scoped GO", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    expect(request.statusCode).toBe(201);
    const decisionId = request.json().data.id as string;

    setActor(people.management.id, ["manager"]);
    const outOfOrder = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/management`,
      payload: {},
    });
    expect(outOfOrder.statusCode).toBe(409);
    expect(outOfOrder.json().error.code).toBe("CONFLICT");

    setActor(people.finance.id, ["finance"]);
    const finance = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/finance`,
      payload: {},
    });
    expect(finance.statusCode).toBe(200);
    expect(finance.json().data.status).toBe("FINANCE_APPROVED");

    // One person cannot approve two stages, even when they hold both roles.
    setActor(people.finance.id, ["finance", "manager"]);
    const sameActor = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/management`,
      payload: {},
    });
    expect(sameActor.statusCode).toBe(409);
    expect(sameActor.json().error.code).toBe("CONFLICT");

    setActor(people.management.id, ["manager"]);
    const management = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/management`,
      payload: {},
    });
    expect(management.statusCode).toBe(200);
    expect(management.json().data.status).toBe("MANAGEMENT_APPROVED");

    setActor(people.legal.id, ["legal"]);
    const legal = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/legal`,
      payload: {},
    });
    expect(legal.statusCode).toBe(200);
    expect(legal.json().data.status).toBe("APPROVED");

    // The approved GO is scope-limited: payroll passes; award payout stays NO-GO.
    setActor(people.finance.id, ["finance"]);
    const pay = await app.inject({
      method: "POST",
      url: "/api/v1/payroll-runs/00000000-0000-4000-8000-0000000000bb/pay",
      payload: {},
    });
    expect(pay.json().error?.code).not.toBe("SETTLEMENT_GO_REQUIRED");
    expect(pay.statusCode).toBe(404);

    const awardBatch = await platformStore.createIncentiveAwardBatch({
      tenantId: tenant.id,
      batchNo: `D07-WRONG-SCOPE-${Date.now()}`,
      awardType: "MANUAL",
      period: "2026-11",
      currency: "CNY",
      createdBy: people.requester.id,
      lines: [{ personId: people.requester.id, amount: "100.00" }],
    });
    const award = await app.inject({
      method: "POST",
      url: `/api/v1/incentive-award-batches/${awardBatch.id}/payments`,
      payload: {
        payments: [{
          lineId: awardBatch.lines[0]!.id,
          paymentRef: "D07-WRONG-SCOPE",
          status: "PAID",
          amount: "100.00",
          currency: "CNY",
          legalEntityId: "ANARI_CN",
          accountingPeriod: "2026-11",
          creditAccount: "CASH",
        }],
      },
    });
    expect(award.statusCode).toBe(403);
    expect(award.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    // A valid scope is still exact: the same active GO cannot authorize USD
    // or a different legal entity even when the payout category matches.
    await expect(
      requireSettlementGo(
        { authContext: { tenantId: tenant.id } } as never,
        platformStore,
        "PAYROLL",
        { currency: "USD", legalEntityRefs: ["OTHER_ENTITY"] },
      ),
    ).rejects.toThrow("SETTLEMENT_GO_REQUIRED");

    const events = await platformStore.listSettlementGoEvents(tenant.id, decisionId);
    expect(events.map((event) => event.eventType)).toEqual([
      "REQUESTED",
      "FINANCE_APPROVED",
      "MANAGEMENT_APPROVED",
      "LEGAL_APPROVED",
    ]);
    expect(new Set(events.map((event) => event.actorPersonId)).size).toBe(4);
    expect(events.every((event) => event.eventHash.length === 64)).toBe(true);
    expect(events[1]?.previousHash).toBe(events[0]?.eventHash);
    expect(events[2]?.previousHash).toBe(events[1]?.eventHash);
    expect(events[3]?.previousHash).toBe(events[2]?.eventHash);
    expect(await platformStore.getActiveSettlementGo(tenant.id)).not.toBeNull();
  });

  it("equity exercise settlement requires its own GO scope and a grant-bound legal entity", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "STRATEGIC_POOL", "EQUITY"] },
    });

    const grantBase = {
      tenantId: tenant.id,
      personId: people.requester.id,
      grantType: "OPTION" as const,
      totalUnits: "100",
      strikePrice: "1.00",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00.000Z",
      vestingStart: "2025-01-01T00:00:00.000Z",
      cliffMonths: 0,
      vestingMonths: 12,
    };
    // A legacy grant deliberately has no legal-entity binding. A tenant-level
    // allowlist must never be used to infer which entity owns this obligation.
    const legacyGrant = await platformStore.createEquityGrant({
      ...grantBase,
      grantCode: `EQ-LEGACY-${Date.now()}`,
    });
    const cnGrant = await platformStore.createEquityGrant({
      ...grantBase,
      grantCode: `EQ-CN-${Date.now()}`,
      legalEntityRef: "ANARI_CN",
    });
    const hkGrant = await platformStore.createEquityGrant({
      ...grantBase,
      grantCode: `EQ-HK-${Date.now()}`,
      legalEntityRef: "ANARI_HK",
    });

    const [legacyExercise, cnExercise, hkExercise] = await Promise.all([
      platformStore.createEquityExercise({
        tenantId: tenant.id,
        grantId: legacyGrant.id,
        units: "10",
        requestedBy: people.requester.id,
      }),
      platformStore.createEquityExercise({
        tenantId: tenant.id,
        grantId: cnGrant.id,
        units: "10",
        requestedBy: people.requester.id,
      }),
      platformStore.createEquityExercise({
        tenantId: tenant.id,
        grantId: hkGrant.id,
        units: "10",
        requestedBy: people.requester.id,
      }),
    ]);
    for (const exercise of [legacyExercise, cnExercise, hkExercise]) {
      await platformStore.approveEquityExercise({
        tenantId: tenant.id,
        exerciseId: exercise.id,
        approvedBy: people.finance.id,
      });
    }

    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["EQUITY_EXERCISE"]);
    expect(request.statusCode).toBe(201);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
    }

    setActor(people.finance.id, ["finance"]);
    const legacy = await app.inject({
      method: "POST",
      url: `/api/v1/equity-exercises/${legacyExercise.id}/settle`,
    });
    expect(legacy.statusCode).toBe(403);
    expect(legacy.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const matching = await app.inject({
      method: "POST",
      url: `/api/v1/equity-exercises/${cnExercise.id}/settle`,
    });
    expect(matching.statusCode).toBe(200);
    expect(matching.json().data.status).toBe("SETTLED");

    const wrongEntity = await app.inject({
      method: "POST",
      url: `/api/v1/equity-exercises/${hkExercise.id}/settle`,
    });
    expect(wrongEntity.statusCode).toBe(403);
    expect(wrongEntity.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");
  });

  it("a PAYROLL-only GO cannot authorize equity exercise settlement", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "STRATEGIC_POOL", "EQUITY"] },
    });
    const grant = await platformStore.createEquityGrant({
      tenantId: tenant.id,
      personId: people.requester.id,
      legalEntityRef: "ANARI_CN",
      grantCode: `EQ-WRONG-SCOPE-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "100",
      strikePrice: "1.00",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00.000Z",
      vestingStart: "2025-01-01T00:00:00.000Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    const exercise = await platformStore.createEquityExercise({
      tenantId: tenant.id,
      grantId: grant.id,
      units: "10",
      requestedBy: people.requester.id,
    });
    await platformStore.approveEquityExercise({
      tenantId: tenant.id,
      exerciseId: exercise.id,
      approvedBy: people.finance.id,
    });

    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    expect(request.statusCode).toBe(201);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
    }

    setActor(people.finance.id, ["finance"]);
    const blocked = await app.inject({
      method: "POST",
      url: `/api/v1/equity-exercises/${exercise.id}/settle`,
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");
    expect((await platformStore.getEquityExercise(tenant.id, exercise.id)).status).toBe("APPROVED");
  });

  it("rejects a changed authorization scope when verifying the request hash chain", async () => {
    const { platformStore, tenant, people } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await platformStore.createSettlementGoRequest({
      tenantId: tenant.id,
      pilotAcceptanceRunId: pilot.id,
      legalEntityRefs: ["ANARI_CN"],
      currencies: ["CNY"],
      payoutScopes: ["PAYROLL"],
      effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      requestedBy: people.requester.id,
    });
    for (const [stage, person] of [
      ["FINANCE", people.finance],
      ["MANAGEMENT", people.management],
      ["LEGAL", people.legal],
    ] as const) {
      await platformStore.approveSettlementGo({
        tenantId: tenant.id,
        decisionId: request.id,
        stage,
        approvedBy: person.id,
      });
    }
    expect(await platformStore.getActiveSettlementGo(tenant.id)).not.toBeNull();

    // Simulate a privileged storage mutation that bypasses the application
    // command path. The immutable REQUESTED event must detect the changed scope.
    const stored = await platformStore.getActiveSettlementGo(tenant.id);
    expect(stored).not.toBeNull();
    stored!.payoutScopes = ["PAYROLL", "EQUITY_EXERCISE"];
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
  });

  it("a stage rejection is terminal and produces an auditable event", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    const decisionId = request.json().data.id as string;
    setActor(people.finance.id, ["finance"]);
    const rejected = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/reject/finance`,
      payload: { reason: "Finance reconciliation incomplete" },
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().data.status).toBe("REJECTED");
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
    const events = await platformStore.listSettlementGoEvents(tenant.id, decisionId);
    expect(events.map((event) => event.eventType)).toEqual(["REQUESTED", "REJECTED"]);
  });

  it("revocation immediately returns the tenant to NO-GO", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
    }
    setActor(people.revoker.id, ["manager"]);
    const revoked = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/revoke`,
      payload: { reason: "Bank mandate was suspended" },
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data.status).toBe("REVOKED");
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
    expect((await platformStore.listSettlementGoEvents(tenant.id, decisionId)).at(-1)?.eventType).toBe("REVOKED");
  });

  it("a newer pilot snapshot invalidates the previous GO until it is re-approved", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
    }
    await platformStore.recordPilotAcceptanceRun({
      tenantId: tenant.id,
      cycleId: CYCLE_ID,
      verdict: "PASS",
      reportHash: "4".repeat(64),
      sourceSnapshotHash: "5".repeat(64),
      evidenceManifestHash: "6".repeat(64),
      report: acceptedReport,
      inputSnapshot: { sourceChanged: true },
      recordedBy: people.requester.id,
    });
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
  });
});
