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
