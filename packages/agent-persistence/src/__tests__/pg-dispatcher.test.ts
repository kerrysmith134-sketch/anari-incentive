import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { AgentRuntime, AgentTask } from "@anari/agent-runtime";
import { MultiTenantAgentDispatcher } from "../pg-dispatcher.js";

describe("multi-tenant dispatcher fault isolation", () => {
  it("releases a failed task lease and continues dispatching other tenants", async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [{ id: "tenant-a" }, { id: "tenant-b" }] })),
    } as unknown as Pool;
    function runtimeFor(tenantId: string, shouldFail: boolean) {
      let claimed = false;
      const taskId = `task-${tenantId}`;
      return {
        claimNextReadyTask: vi.fn(async () => {
          if (claimed) return undefined;
          claimed = true;
          return { id: taskId } as unknown as AgentTask;
        }),
        renewTaskLease: vi.fn(async () => true),
        run: vi.fn(async () => {
          if (shouldFail) throw new Error("simulated task failure");
          return { id: taskId } as unknown as AgentTask;
        }),
        releaseTaskLease: vi.fn(async () => true),
      } as unknown as AgentRuntime;
    }
    const tenantA = runtimeFor("tenant-a", true);
    const tenantB = runtimeFor("tenant-b", false);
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
      expect(round.total).toBe(2);
      expect(round.perTenant).toEqual({ "tenant-a": 1, "tenant-b": 1 });
      expect(tenantA.run).toHaveBeenCalledTimes(1);
      expect(tenantA.releaseTaskLease).toHaveBeenCalledTimes(1);
      expect(tenantB.run).toHaveBeenCalledTimes(1);
      expect(tenantB.releaseTaskLease).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
