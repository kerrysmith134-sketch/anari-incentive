import { describe, expect, it, vi } from "vitest";
import type { AgentScheduler } from "../scheduler.js";
import { OutboxPoller, type OutboxEvent, type OutboxSource } from "../outbox.js";

const event: OutboxEvent = {
  id: "outbox-event-1",
  tenantId: "tenant-b",
  eventType: "ContributionClaimSubmitted",
  payload: { claimId: "claim-1" },
  occurredAt: "2026-11-29T10:00:00.000Z",
  claimAttempt: 2,
};

describe("OutboxPoller tenant-scoped claims", () => {
  it("passes the same signed tenant allowlist to recovery, claim and publish acknowledgement", async () => {
    const source: OutboxSource = {
      claimBatch: vi.fn(async () => []),
      recoverExpiredClaims: vi.fn(async () => 0),
      claimBatchAtomic: vi.fn(async () => [event]),
      markPublished: vi.fn(async () => undefined),
    };
    const scheduler = {
      tenant: "tenant-a",
      emit: vi.fn(async () => []),
    } as unknown as AgentScheduler;
    const schedulerFor = vi.fn(() => scheduler);
    const poller = new OutboxPoller(source, scheduler, 20, { schedulerFor });
    const scope = {
      workerId: "worker-1",
      leaseMs: 60_000,
      tenantIds: ["tenant-a", "tenant-b"],
    };

    await expect(poller.pollOnce(scope)).resolves.toEqual([]);

    expect(source.recoverExpiredClaims).toHaveBeenCalledWith(scope);
    expect(source.claimBatchAtomic).toHaveBeenCalledWith({
      ...scope,
      limit: 20,
    });
    expect(schedulerFor).toHaveBeenCalledWith("tenant-b");
    expect(source.markPublished).toHaveBeenCalledWith(
      {
        id: event.id,
        tenantId: event.tenantId,
        claimAttempt: event.claimAttempt,
      },
      scope,
    );
  });

  it("keeps the single-tenant path explicitly bound to its tenant", async () => {
    const source: OutboxSource = {
      claimBatch: vi.fn(async () => []),
      recoverExpiredClaims: vi.fn(async () => 0),
      claimBatchAtomic: vi.fn(async () => []),
      markPublished: vi.fn(async () => undefined),
    };
    const scheduler = {
      tenant: "tenant-a",
      emit: vi.fn(async () => []),
    } as unknown as AgentScheduler;
    const poller = new OutboxPoller(source, scheduler);
    const scope = {
      workerId: "worker-single",
      leaseMs: 30_000,
      tenantId: "tenant-a",
    };

    await poller.pollOnce(scope);

    expect(source.recoverExpiredClaims).toHaveBeenCalledWith(scope);
    expect(source.claimBatchAtomic).toHaveBeenCalledWith({
      ...scope,
      limit: 50,
    });
  });
});
