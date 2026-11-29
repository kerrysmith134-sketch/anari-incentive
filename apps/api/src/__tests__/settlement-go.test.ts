/**
 * D-07：正式结算 GO 闸门——新租户默认只跑影子结算，创建批次/导出/支付
 * 均返回稳定 403 SETTLEMENT_GO_REQUIRED；显式开启后才放行。
 */
import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { MemoryPlatformStore } from "../platform-store.js";
import { Store } from "../store.js";
import { requireSettlementGo } from "../http-helpers.js";

const ADMIN = "00000000-0000-4000-8000-000000000001";

function setup() {
  const platformStore = new MemoryPlatformStore();
  return (async () => {
    const tenant = await platformStore.createTenant({
      name: "Shadow tenant",
      slug: `shadow-${Date.now()}`,
    });
    // 薪酬/战略池模块先启用，才能观察 GO 闸门本身。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "STRATEGIC_POOL"] },
    });
    const appStore = new Store(tenant.id);
    const app = buildApp(
      () => appStore,
      undefined,
      {
        async authenticate() {
          return {
            tenantId: tenant.id,
            userId: "finance-1",
            roles: ["admin", "finance"],
            personId: ADMIN,
          };
        },
      },
      platformStore,
    );
    return { app, platformStore, tenant };
  })();
}

describe("D-07 settlement GO gate", () => {
  it("新租户（默认无 GO）：创建结算批次 → 403 SETTLEMENT_GO_REQUIRED", async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/settlement-batches",
      payload: {
        cycleId: "00000000-0000-4000-8000-000000000020",
        batchNo: `SB-${Date.now()}`,
        kind: "STANDARD",
        currency: "CNY",
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");
  });

  it("新租户：结算导出与薪酬支付同样被闸门拦住", async () => {
    const { app } = await setup();
    const exportRes = await app.inject({
      method: "POST",
      url: "/api/v1/settlement-batches/00000000-0000-4000-8000-0000000000aa/exports",
      payload: { exportedBy: ADMIN },
    });
    expect(exportRes.statusCode).toBe(403);
    expect(exportRes.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const payRes = await app.inject({
      method: "POST",
      url: "/api/v1/payroll-runs/00000000-0000-4000-8000-0000000000bb/pay",
      payload: {},
    });
    expect(payRes.statusCode).toBe(403);
    expect(payRes.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");
  });

  it("股权行权结算也必须经过 D-07 GO 闸门", async () => {
    const { app, platformStore, tenant } = await setup();
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "STRATEGIC_POOL", "EQUITY"] },
    });

    const blocked = await app.inject({
      method: "POST",
      url: "/api/v1/equity-exercises/00000000-0000-4000-8000-0000000000ef/settle",
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: {
        modules: ["PAYROLL", "STRATEGIC_POOL", "EQUITY"],
        settlementGo: true,
      },
    });
    const allowedPastGate = await app.inject({
      method: "POST",
      url: "/api/v1/equity-exercises/00000000-0000-4000-8000-0000000000ef/settle",
    });
    expect(allowedPastGate.statusCode).toBe(404);
    expect(allowedPastGate.json().error.code).not.toBe("SETTLEMENT_GO_REQUIRED");
  });

  it("GO-enabled finance can settle an approved equity exercise end-to-end", async () => {
    const { app, platformStore, tenant } = await setup();
    const employee = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "EQ-EMP",
      displayName: "Equity Employee",
    });
    const approver = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "EQ-APP",
      displayName: "Equity Approver",
    });
    const grant = await platformStore.createEquityGrant({
      tenantId: tenant.id,
      personId: employee.id,
      grantCode: `EQ-GO-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "1000",
      strikePrice: "1.25",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00.000Z",
      vestingStart: "2025-01-01T00:00:00.000Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    const exercise = await platformStore.createEquityExercise({
      tenantId: tenant.id,
      grantId: grant.id,
      units: "100",
      requestedBy: employee.id,
    });
    await platformStore.approveEquityExercise({
      tenantId: tenant.id,
      exerciseId: exercise.id,
      approvedBy: approver.id,
    });
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: {
        modules: ["PAYROLL", "STRATEGIC_POOL", "EQUITY"],
        settlementGo: true,
      },
    });

    const settled = await app.inject({
      method: "POST",
      url: `/api/v1/equity-exercises/${exercise.id}/settle`,
    });
    expect(settled.statusCode).toBe(200);
    expect(settled.json().data.status).toBe("SETTLED");
    expect(settled.json().data.settledAt).toBeTruthy();
  });

  it("租户显式开启 GO 后，闸门放行（后续业务错误不再是 GO 码）", async () => {
    const { app, platformStore, tenant } = await setup();
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL"], settlementGo: true },
    });
    const payRes = await app.inject({
      method: "POST",
      url: "/api/v1/payroll-runs/00000000-0000-4000-8000-0000000000bb/pay",
      payload: {},
    });
    expect(payRes.json().error?.code).not.toBe("SETTLEMENT_GO_REQUIRED");
    // 运行不存在 → NOT_FOUND（证明已越过 GO 闸门进入业务校验）
    expect(payRes.statusCode).toBe(404);
  });

  it("新租户：奖励批次导出、确认与支付回执均被 GO 闸门拦住", async () => {
    const { app } = await setup();
    const batchId = "00000000-0000-4000-8000-0000000000cc";

    const exportState = await app.inject({
      method: "POST",
      url: `/api/v1/incentive-award-batches/${batchId}/commands`,
      payload: { command: "EXPORT" },
    });
    expect(exportState.statusCode).toBe(403);
    expect(exportState.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const exportFile = await app.inject({
      method: "GET",
      url: `/api/v1/incentive-award-batches/${batchId}/export`,
    });
    expect(exportFile.statusCode).toBe(403);
    expect(exportFile.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const acknowledge = await app.inject({
      method: "POST",
      url: `/api/v1/incentive-award-batches/${batchId}/commands`,
      payload: { command: "ACKNOWLEDGE", paymentRef: "BANK-ACK" },
    });
    expect(acknowledge.statusCode).toBe(403);
    expect(acknowledge.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const settlementBatchAck = await app.inject({
      method: "POST",
      url: "/api/v1/settlement-batches/00000000-0000-4000-8000-0000000000ab/commands",
      payload: { command: "ACKNOWLEDGE", externalReference: "BANK-ACK" },
    });
    expect(settlementBatchAck.statusCode).toBe(403);
    expect(settlementBatchAck.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const settlementExportAck = await app.inject({
      method: "POST",
      url: "/api/v1/settlement-exports/00000000-0000-4000-8000-0000000000ac/acknowledge",
      payload: { externalReference: "BANK-ACK" },
    });
    expect(settlementExportAck.statusCode).toBe(403);
    expect(settlementExportAck.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const paymentReceipt = await app.inject({
      method: "POST",
      url: `/api/v1/incentive-award-batches/${batchId}/payments`,
      payload: {},
    });
    expect(paymentReceipt.statusCode).toBe(403);
    expect(paymentReceipt.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const strategicSettlement = await app.inject({
      method: "POST",
      url: "/api/v1/strategic-pool-cases/00000000-0000-4000-8000-0000000000ee/settle",
    });
    expect(strategicSettlement.statusCode).toBe(403);
    expect(strategicSettlement.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const bountyPaid = await app.inject({
      method: "POST",
      url: "/api/v1/bounties/00000000-0000-4000-8000-0000000000ff/accept",
      payload: { reviewerPersonId: ADMIN, paymentRef: "BANK-REF" },
    });
    expect(bountyPaid.statusCode).toBe(403);
    expect(bountyPaid.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");
  });

  it("新租户：工资单导出、银行文件和工资反转均受 GO 闸门保护", async () => {
    const { app } = await setup();
    const runId = "00000000-0000-4000-8000-0000000000dd";
    for (const [method, suffix, payload] of [
      ["GET", "export", undefined],
      ["GET", "bank-file", undefined],
      ["GET", "tax-filing", undefined],
      ["POST", "reverse", { reason: "test reversal", reversedBy: ADMIN }],
    ] as const) {
      const response = await app.inject({
        method,
        url: `/api/v1/payroll-runs/${runId}/${suffix}`,
        payload,
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");
    }
  });

  it("未注册租户不能通过缺失租户记录获得隐式 GO", async () => {
    const platformStore = new MemoryPlatformStore();
    const app = buildApp(
      () => new Store("unregistered-tenant"),
      undefined,
      {
        async authenticate() {
          return {
            tenantId: "unregistered-tenant",
            userId: "finance-1",
            roles: ["admin", "finance"],
            personId: ADMIN,
          };
        },
      },
      platformStore,
    );
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/settlement-batches",
      payload: {
        cycleId: "00000000-0000-4000-8000-000000000020",
        batchNo: "UNREGISTERED-GO",
        kind: "STANDARD",
        currency: "CNY",
      },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).not.toBe("SETTLEMENT_GO_REQUIRED");
  });

  it("租户配置存储故障不能被当作 GO 授权", async () => {
    const request = { authContext: { tenantId: "tenant-demo" } } as never;
    await expect(
      requireSettlementGo(request, {
        async getTenant() {
          throw new Error("TENANT_STORE_UNAVAILABLE");
        },
      }),
    ).rejects.toThrow("TENANT_STORE_UNAVAILABLE");
  });

  it("演示租户（seed 已开启 GO）不被闸门拦截", async () => {
    const platformStore = new MemoryPlatformStore({
      demoTenant: {
        id: "tenant-demo",
        name: "Demo tenant",
        slug: "demo-tenant",
        settlementGo: true,
      },
    });
    const app = buildApp(
      () => new Store("tenant-demo"),
      undefined,
      {
        async authenticate() {
          return {
            tenantId: "tenant-demo",
            userId: "finance-1",
            roles: ["admin", "finance"],
            personId: ADMIN,
          };
        },
      },
      platformStore,
    );
    const payRes = await app.inject({
      method: "POST",
      url: "/api/v1/payroll-runs/00000000-0000-4000-8000-0000000000bb/pay",
      payload: {},
    });
    expect(payRes.json().error?.code).not.toBe("SETTLEMENT_GO_REQUIRED");
  });
});
