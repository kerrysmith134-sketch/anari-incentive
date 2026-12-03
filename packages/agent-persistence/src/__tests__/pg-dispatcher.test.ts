import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { MultiTenantAgentDispatcher } from "../pg-dispatcher.js";

describe("MultiTenantAgentDispatcher signed tenant scope", () => {
  it("intersects the verified tenant allowlist with existing tenant IDs", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({
      rows: [
        { id: "tenant-a" },
        { id: "tenant-b" },
        // A misbehaving/mock DB result must never widen the signed allowlist.
        { id: "tenant-outside-scope" },
      ],
    }));
    const pool = { query } as unknown as Pool;
    const dispatcher = new MultiTenantAgentDispatcher({
      pool,
      tenantIdsProvider: async () => [
        "tenant-b",
        "tenant-a",
        "tenant-b",
      ],
      runtimeFactory: vi.fn() as never,
      workerId: "worker-test",
    });

    await expect(dispatcher.listTenantIds()).resolves.toEqual([
      "tenant-a",
      "tenant-b",
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toContain(
      "WHERE id::text = ANY($1::text[])",
    );
    expect(query.mock.calls[0]?.[1]).toEqual([["tenant-b", "tenant-a"]]);
  });

  it("does not query or enumerate tenants for an empty signed scope", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({
      rows: [],
    }));
    const dispatcher = new MultiTenantAgentDispatcher({
      pool: { query } as unknown as Pool,
      tenantIdsProvider: async () => [],
      runtimeFactory: vi.fn() as never,
      workerId: "worker-empty-scope",
    });

    await expect(dispatcher.listTenantIds()).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});

import type { Pool } from "pg";
import type { AgentRuntime, AgentTask } from "@anari/agent-runtime";
import { MultiTenantAgentDispatcher } from "../pg-dispatcher.js";

describe("multi-tenant dispatcher fault isolation", () => {
  it("continues to other tenants when a tenant's claimed execution fails", async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [{ id: "tenant-a" }, { id: "tenant-b" }] })),
    } as unknown as Pool;

    function runtimeFor(shouldFail: boolean) {
      let claimed = false;
      return {
        runClaimed: vi.fn(async () => {
          if (claimed) return undefined;
          claimed = true;
          if (shouldFail) throw new Error("simulated lease/run failure");
          return { id: "task-tenant-b" } as unknown as AgentTask;
        }),
      } as unknown as AgentRuntime;
    }

    const tenantA = runtimeFor(true);
    const tenantB = runtimeFor(false);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const dispatcher = new MultiTenantAgentDispatcher({
        pool,
        // 签名租户作用域（NPV2-022 signed scope）：授权上限来自已验签 claim，
        // 与 DB 枚举求交集；测试签发全部两个租户以驱动故障隔离断言。
        tenantIdsProvider: async () => ["tenant-a", "tenant-b"],
        workerId: "fault-isolation-worker",
        leaseMs: 30_000,
        perTenantBatch: 1,
        runtimeFactory: (tenantId) => tenantId === "tenant-a" ? tenantA : tenantB,
      });
      const round = await dispatcher.dispatchOnce();
      expect(round.total).toBe(1);
      expect(round.perTenant).toEqual({ "tenant-b": 1 });
      expect(tenantA.runClaimed).toHaveBeenCalledTimes(1);
      expect(tenantB.runClaimed).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
