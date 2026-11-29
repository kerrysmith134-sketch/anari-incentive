import { describe, expect, it, vi } from "vitest";
import {
  buildCycleReadinessManagerNotification,
  runCycleReadinessSweep,
  selectCycleReadinessTargets,
} from "../cycle-readiness-scheduler.js";

const baseReport = {
  cycleId: "11111111-1111-4111-8111-111111111111",
  ready: false,
  checks: [
    {
      gate: "DATA" as const,
      status: "PASS" as const,
      detail: "no blocking data-quality issues",
      sources: [],
    },
    {
      gate: "POLICY" as const,
      status: "BLOCKED" as const,
      detail: "policy version pv-1 is not published",
      sources: [{ type: "POLICY_VERSION", id: "22222222-2222-4222-8222-222222222222" }],
    },
    {
      gate: "EVALUATION" as const,
      status: "NOT_MEASURABLE" as const,
      detail: "no evaluation drafts in this cycle",
      sources: [],
    },
  ],
};

describe("buildCycleReadinessManagerNotification", () => {
  it("creates a manager notification with blocking gates and source references", () => {
    const notification = buildCycleReadinessManagerNotification(baseReport);
    expect(notification.audience).toBe("MANAGER");
    expect(notification.sourceType).toBe("EVALUATION_CYCLE");
    expect(notification.sourceId).toBe(baseReport.cycleId);
    expect(notification.title).toContain("尚未就绪");
    expect(notification.body).toContain("[BLOCKED] POLICY");
    expect(notification.body).toContain("[NOT_MEASURABLE] EVALUATION");
    expect(notification.body).toContain("POLICY_VERSION:22222222-2222-4222-8222-222222222222");
    expect(notification.body).not.toContain("no blocking data-quality issues");
    expect(notification.idempotencyKey.length).toBeLessThanOrEqual(256);
  });

  it("uses a stable idempotency key regardless of check/source order", () => {
    const first = buildCycleReadinessManagerNotification(baseReport);
    const second = buildCycleReadinessManagerNotification({
      ...baseReport,
      checks: [
        {
          ...baseReport.checks[2]!,
          sources: [],
        },
        {
          ...baseReport.checks[1]!,
          sources: [...baseReport.checks[1]!.sources].reverse(),
        },
        baseReport.checks[0]!,
      ],
    });
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
  });

  it("changes the idempotency key when the gate state or evidence changes", () => {
    const first = buildCycleReadinessManagerNotification(baseReport);
    const changed = buildCycleReadinessManagerNotification({
      ...baseReport,
      checks: baseReport.checks.map((check) =>
        check.gate === "POLICY"
          ? { ...check, status: "PASS" as const, detail: "policy is published" }
          : check,
      ),
    });
    expect(changed.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("announces readiness without implying approval, lock or payment", () => {
    const ready = buildCycleReadinessManagerNotification({
      cycleId: baseReport.cycleId,
      ready: true,
      checks: baseReport.checks.map((check) => ({
        ...check,
        status: "PASS" as const,
      })),
    });
    expect(ready.title).toContain("周期就绪");
    expect(ready.body).toContain("不得自动批准");
  });
});

describe("selectCycleReadinessTargets", () => {
  it("returns every unsettled monthly/quarterly/annual cycle oldest first", () => {
    const cycles = [
      { id: "annual", status: "OPEN", startsAt: "2026-01-01T00:00:00.000Z" },
      { id: "settled", status: "SETTLED", startsAt: "2025-01-01T00:00:00.000Z" },
      { id: "month", status: "OPEN", startsAt: "2026-03-01T00:00:00.000Z" },
      { id: "quarter", status: "IN_REVIEW", startsAt: "2026-04-01T00:00:00.000Z" },
    ];

    const targets = selectCycleReadinessTargets(cycles);

    expect(targets.map((cycle) => cycle.id)).toEqual([
      "annual",
      "month",
      "quarter",
    ]);
    expect(cycles.map((cycle) => cycle.id)).toEqual([
      "annual",
      "settled",
      "month",
      "quarter",
    ]);
  });

  it("uses cycle id as a deterministic tie-breaker", () => {
    const targets = selectCycleReadinessTargets([
      { id: "z-cycle", status: "OPEN", startsAt: "2026-01-01T00:00:00.000Z" },
      { id: "a-cycle", status: "OPEN", startsAt: "2026-01-01T00:00:00.000Z" },
    ]);
    expect(targets.map((cycle) => cycle.id)).toEqual(["a-cycle", "z-cycle"]);
  });

  it("returns an empty target list when every cycle is settled", () => {
    expect(
      selectCycleReadinessTargets([
        { id: "old", status: "SETTLED", startsAt: "2025-01-01T00:00:00.000Z" },
      ]),
    ).toEqual([]);
  });
});

describe("runCycleReadinessSweep", () => {
  it("continues after one cycle fails and records a cycle-scoped failure", async () => {
    const calls: string[] = [];
    const failures: string[] = [];
    const outcomes = await runCycleReadinessSweep(
      [
        { id: "later", status: "OPEN", startsAt: "2026-04-01T00:00:00.000Z" },
        { id: "broken", status: "OPEN", startsAt: "2026-02-01T00:00:00.000Z" },
        { id: "first", status: "OPEN", startsAt: "2026-01-01T00:00:00.000Z" },
      ],
      async (cycle) => {
        calls.push(cycle.id);
        if (cycle.id === "broken") throw new Error("malformed cycle");
        return { ...baseReport, cycleId: cycle.id };
      },
      (cycle) => failures.push(cycle.id),
    );

    expect(calls).toEqual(["first", "broken", "later"]);
    expect(failures).toEqual(["broken"]);
    expect(outcomes).toEqual([
      "readiness:first:NOT_READY",
      "readiness:broken:FAILED",
      "readiness:later:NOT_READY",
    ]);
  });

  it("retries notification publication on the next sweep if the API write fails", async () => {
    const onReport = vi.fn(async () => {
      throw new Error("notification API unavailable");
    });
    const failures: string[] = [];
    const outcomes = await runCycleReadinessSweep(
      [{ id: "cycle-a", status: "OPEN", startsAt: "2026-01-01T00:00:00.000Z" }],
      async () => ({ ...baseReport, cycleId: "cycle-a" }),
      (cycle) => failures.push(cycle.id),
      onReport,
    );
    expect(onReport).toHaveBeenCalledOnce();
    expect(failures).toEqual(["cycle-a"]);
    expect(outcomes).toEqual(["readiness:cycle-a:FAILED"]);
  });

  it("reports no open cycle instead of falling back to a settled cycle", async () => {
    const run = vi.fn(async () => baseReport);
    const outcomes = await runCycleReadinessSweep(
      [{ id: "settled", status: "SETTLED", startsAt: "2025-01-01T00:00:00.000Z" }],
      run,
    );
    expect(outcomes).toEqual(["readiness:NO_OPEN_CYCLE"]);
    expect(run).not.toHaveBeenCalled();
  });
});
