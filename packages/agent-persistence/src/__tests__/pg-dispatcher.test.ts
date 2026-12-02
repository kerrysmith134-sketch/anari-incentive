import { describe, expect, it, vi } from "vitest";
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
