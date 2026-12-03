import { createHash } from "node:crypto";

export interface CycleReadinessCandidate {
  id: string;
  status: string;
  startsAt: string;
}

export interface CycleReadinessNotificationCheck {
  gate: string;
  status: "PASS" | "BLOCKED" | "WARN" | "NOT_MEASURABLE";
  detail: string;
  sources: Array<{ type: string; id: string }>;
}

export interface CycleReadinessNotificationReport {
  cycleId: string;
  ready: boolean;
  checks: CycleReadinessNotificationCheck[];
}

export interface CycleReadinessManagerNotification {
  audience: "MANAGER";
  title: string;
  body: string;
  sourceType: "EVALUATION_CYCLE";
  sourceId: string;
  idempotencyKey: string;
}

const REQUIRED_GATES = new Set([
  "POLICY",
  "LEGAL",
  "EVALUATION",
  "CALCULATION",
  "APPROVAL",
]);

/**
 * Convert a read-only readiness report into one durable manager notification.
 *
 * The content digest deliberately excludes generatedAt. Repeated scans of an
 * unchanged report therefore hit the same notification idempotency key, while
 * a changed gate, detail, or evidence reference produces a new notification.
 */
export function buildCycleReadinessManagerNotification(
  report: CycleReadinessNotificationReport,
): CycleReadinessManagerNotification {
  const checks = report.checks
    .map((check) => ({
      gate: check.gate,
      status: check.status,
      detail: check.detail.trim(),
      sources: [...check.sources]
        .map((source) => ({ type: source.type, id: source.id }))
        .sort(
          (left, right) =>
            left.type.localeCompare(right.type) ||
            left.id.localeCompare(right.id),
        ),
    }))
    .sort(
      (left, right) =>
        left.gate.localeCompare(right.gate) ||
        left.status.localeCompare(right.status),
    );

  const state = { cycleId: report.cycleId, ready: report.ready, checks };
  const digest = createHash("sha256")
    .update(JSON.stringify(state))
    .digest("hex")
    .slice(0, 32);

  const actionable = checks.filter(
    (check) =>
      check.status === "BLOCKED" ||
      (check.status === "NOT_MEASURABLE" && REQUIRED_GATES.has(check.gate)),
  );

  const title = report.ready
    ? `周期就绪：${report.cycleId}`
    : `周期尚未就绪：${report.cycleId}`;

  const lines = report.ready
    ? ["所有必需就绪门禁均已通过。该通知仅报告状态，不执行锁账或结算。"]
    : actionable.length > 0
      ? actionable.map((check) => {
          const refs = check.sources
            .slice(0, 8)
            .map((source) => `${source.type}:${source.id}`)
            .join(", ");
          return [
            `[${check.status}] ${check.gate}: ${check.detail}`,
            refs ? `来源：${refs}` : "",
          ]
            .filter(Boolean)
            .join("\n");
        })
      : [
          "周期尚未就绪。请管理者检查当前就绪报告并确认缺少的前置条件。",
        ];

  return {
    audience: "MANAGER",
    title,
    body: [
      `评价周期：${report.cycleId}`,
      ...lines,
      "AI 仅负责检查与提醒；不得自动批准评价、锁定计算或发起奖励支付。",
    ].join("\n\n"),
    sourceType: "EVALUATION_CYCLE",
    sourceId: report.cycleId,
    idempotencyKey: `cycle-readiness:${report.cycleId}:${digest}`,
  };
}

/**
 * Return every unsettled cycle in deterministic chronological order.
 *
 * Worker readiness checks are read-only, so scanning each cycle is safe.
 * Returning a fresh array avoids mutating the persistence adapter's result.
 */
export function selectCycleReadinessTargets<TCycle extends CycleReadinessCandidate>(
  cycles: readonly TCycle[],
): TCycle[] {
  return cycles
    .filter((cycle) => cycle.status !== "SETTLED")
    .slice()
    .sort(
      (left, right) =>
        left.startsAt.localeCompare(right.startsAt) ||
        left.id.localeCompare(right.id),
    );
}

export async function runCycleReadinessSweep<TCycle extends CycleReadinessCandidate>(
  cycles: readonly TCycle[],
  run: (cycle: TCycle) => Promise<CycleReadinessNotificationReport>,
  onError?: (cycle: TCycle, error: unknown) => void,
  onReport?: (
    cycle: TCycle,
    report: CycleReadinessNotificationReport,
  ) => Promise<void>,
): Promise<string[]> {
  const targets = selectCycleReadinessTargets(cycles);
  if (targets.length === 0) return ["readiness:NO_OPEN_CYCLE"];

  const outcomes: string[] = [];
  for (const cycle of targets) {
    try {
      const report = await run(cycle);
      // Publishing the durable manager notification is part of the sweep:
      // if it fails, record the cycle as failed so the next sweep retries.
      if (onReport) await onReport(cycle, report);
      outcomes.push(`readiness:${cycle.id}:${report.ready ? "READY" : "NOT_READY"}`);
    } catch (error) {
      outcomes.push(`readiness:${cycle.id}:FAILED`);
      onError?.(cycle, error);
    }
  }
  return outcomes;
}
