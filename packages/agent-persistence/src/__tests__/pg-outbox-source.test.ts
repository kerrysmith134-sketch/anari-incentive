import { describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { PgOutboxSource } from "../pg-outbox-source.js";

function poolHarness(rows: Array<Record<string, unknown>> = []) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.includes("SELECT id, tenant_id, event_type")) {
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("RETURNING attempt_count")) {
        return { rows: [{ attempt_count: 2 }], rowCount: 1 };
      }
      if (sql.includes("UPDATE outbox_events")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: vi.fn(),
  };
  const pool = {
    connect: vi.fn(async () => client),
  } as unknown as Pool;
  return { pool, client, calls };
}

describe("PgOutboxSource signed tenant boundaries", () => {
  it("filters multi-tenant atomic claims by the explicit tenant allowlist", async () => {
    const { pool, calls } = poolHarness([{
      id: "event-1",
      tenant_id: "tenant-b",
      event_type: "ContributionClaimSubmitted",
      payload: { claimId: "claim-1" },
      occurred_at: "2026-11-29T10:00:00.000Z",
    }]);
    const source = new PgOutboxSource(pool, "tenant-default");

    const events = await source.claimBatchAtomic({
      workerId: "worker-1",
      leaseMs: 30_000,
      limit: 10,
      tenantIds: ["tenant-a", "tenant-b"],
    });

    expect(events.map((event) => event.tenantId)).toEqual(["tenant-b"]);
    expect(events.map((event) => event.claimAttempt)).toEqual([2]);
    const select = calls.find((call) => call.sql.includes("SELECT id, tenant_id, event_type"));
    expect(select?.sql).toContain("tenant_id = ANY($2::uuid[])");
    expect(select?.values).toEqual([10, ["tenant-a", "tenant-b"]]);
    const claimUpdate = calls.find((call) =>
      call.sql.includes("SET claimed_by = $2"),
    );
    expect(claimUpdate?.sql).toContain("WHERE id = $1 AND tenant_id = $4");
    expect(claimUpdate?.sql).toContain(
      "claimed_until = now() + ($3::bigint * interval '1 millisecond')",
    );
    expect(claimUpdate?.values).toEqual([
      "event-1",
      "worker-1",
      30_000,
      "tenant-b",
    ]);
  });

  it("scopes expired lease recovery to the same tenant allowlist", async () => {
    const { pool, calls } = poolHarness();
    const source = new PgOutboxSource(pool, "tenant-default");

    await source.recoverExpiredClaims({
      workerId: "worker-1",
      leaseMs: 30_000,
      tenantIds: ["tenant-a", "tenant-b"],
    });

    const recovery = calls.find((call) =>
      call.sql.includes("SET claimed_by = NULL"),
    );
    expect(recovery?.sql).toContain("tenant_id = ANY($1::uuid[])");
    expect(recovery?.values).toEqual([["tenant-a", "tenant-b"]]);
  });

  it("fences publish acknowledgement by signed tenant scope and live worker lease", async () => {
    const { pool, calls } = poolHarness();
    const source = new PgOutboxSource(pool, "tenant-default");
    const claim = {
      workerId: "worker-1",
      leaseMs: 30_000,
      tenantIds: ["tenant-a", "tenant-b"],
    };

    await source.markPublished({ id: "event-1", tenantId: "tenant-b", claimAttempt: 2 }, claim);

    const acknowledgement = calls.find((call) =>
      call.sql.includes("SET published_at"),
    );
    expect(acknowledgement?.sql).toContain("id = $1");
    expect(acknowledgement?.sql).toContain("tenant_id = $2");
    expect(acknowledgement?.sql).toContain("claimed_by = $3");
    expect(acknowledgement?.sql).toContain("claimed_until > now()");
    expect(acknowledgement?.sql).toContain("attempt_count = $4");
    expect(acknowledgement?.sql).toContain("published_at IS NULL");
    expect(acknowledgement?.values).toEqual(["event-1", "tenant-b", "worker-1", 2]);
  });

  it("rejects acknowledgements outside the signed tenant allowlist before DB access", async () => {
    const { pool } = poolHarness();
    const source = new PgOutboxSource(pool, "tenant-default");

    await expect(source.markPublished(
      { id: "event-1", tenantId: "tenant-outside", claimAttempt: 2 },
      { workerId: "worker-1", leaseMs: 30_000, tenantIds: ["tenant-a", "tenant-b"] },
    )).rejects.toThrow("OUTBOX_PUBLISH_TENANT_SCOPE_MISMATCH");
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it("rejects acknowledgements after lease expiry or reassignment", async () => {
    const { pool, client } = poolHarness();
    vi.mocked(client.query).mockImplementation(async (sql: string, values?: unknown[]) => {
      if (sql.includes("SET published_at")) return { rows: [], rowCount: 0 } as never;
      return { rows: [], rowCount: 0 } as never;
    });
    const source = new PgOutboxSource(pool, "tenant-default");

    await expect(source.markPublished(
      { id: "event-1", tenantId: "tenant-a", claimAttempt: 1 },
      { workerId: "stale-worker", leaseMs: 30_000, tenantId: "tenant-a" },
    )).rejects.toThrow("OUTBOX_PUBLISH_LEASE_FENCE_MISMATCH");
  });

  it("rejects stale fencing tokens even when the same worker reclaims the event", async () => {
    const { pool, client } = poolHarness();
    vi.mocked(client.query).mockImplementation(async (sql: string) => {
      if (sql.includes("SET published_at")) return { rows: [], rowCount: 0 } as never;
      return { rows: [], rowCount: 0 } as never;
    });
    const source = new PgOutboxSource(pool, "tenant-default");

    await expect(source.markPublished(
      { id: "event-1", tenantId: "tenant-a", claimAttempt: 4 },
      { workerId: "same-worker", leaseMs: 30_000, tenantId: "tenant-a" },
    )).rejects.toThrow("OUTBOX_PUBLISH_LEASE_FENCE_MISMATCH");
  });

  it("requires explicit claim context for privileged publish acknowledgements", async () => {
    const { pool } = poolHarness();
    const source = new PgOutboxSource(pool, "tenant-default");
    await expect(
      source.markPublished({ id: "event-1", tenantId: "tenant-default", claimAttempt: 1 }),
    ).rejects.toThrow("OUTBOX_PUBLISH_SCOPE_REQUIRED");
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it("fails closed for an empty multi-tenant scope without opening a DB transaction", async () => {
    const { pool, client } = poolHarness();
    const source = new PgOutboxSource(pool, "tenant-default");

    await expect(source.claimBatchAtomic({
      workerId: "worker-empty",
      leaseMs: 30_000,
      limit: 10,
      tenantIds: [],
    })).resolves.toEqual([]);
    await expect(source.recoverExpiredClaims({
      workerId: "worker-empty",
      leaseMs: 30_000,
      tenantIds: [],
    })).resolves.toBe(0);

    expect(pool.connect).not.toHaveBeenCalled();
    expect(client.query).not.toHaveBeenCalled();
  });

  it("fails if an event acknowledgement cannot match its tenant", async () => {
    const { pool } = poolHarness();
    const source = new PgOutboxSource(pool, "tenant-default");
    const client = await pool.connect();
    vi.mocked(client.query).mockImplementation(async (sql: string, values?: unknown[]) => {
      if (sql.includes("UPDATE outbox_events SET published_at")) {
        return { rows: [], rowCount: 0 } as never;
      }
      return { rows: [], rowCount: 0 } as never;
    });

    await expect(
      source.markPublished(
        { id: "event-1", tenantId: "tenant-wrong" },
        { workerId: "worker-1", leaseMs: 30_000, tenantIds: ["tenant-a"] },
      ),
    ).rejects.toThrow("OUTBOX_PUBLISH_TENANT_SCOPE_MISMATCH");
  });
});
