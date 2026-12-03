import { randomUUID } from "node:crypto";
import type { PolicyApplicability, PolicyDefinition } from "@anari/domain";
import type { AgentContext, AgentTool } from "./types.js";

async function notify(
  context: AgentContext,
  input: Record<string, unknown>,
  kind: "EVIDENCE" | "OWNER" | "FINANCE" | "MANAGER",
) {
  const targetId =
    typeof input.targetId === "string" ? input.targetId : undefined;
  const targetType =
    typeof input.targetType === "string" ? input.targetType : undefined;
  let recipientPersonId: string | undefined;
  if (kind === "OWNER" || kind === "EVIDENCE") {
    if (targetType === "PERSON" && targetId) {
      recipientPersonId = targetId;
    } else if (targetId) {
      const workPackage = (await context.listWorkPackages()).find(
        (candidate) => candidate.id === targetId,
      );
      recipientPersonId = workPackage?.ownerPersonId;
    }
  }
  const audience =
    kind === "FINANCE"
      ? "FINANCE"
      : kind === "MANAGER" || !recipientPersonId
        ? "MANAGER"
        : "PERSON";
  const title =
    kind === "FINANCE"
      ? "Finance action required"
      : kind === "MANAGER"
        ? "Agent escalation"
        : kind === "EVIDENCE"
          ? "Evidence requested"
          : "Action required";
  const finding =
    typeof input.finding === "string" ? input.finding : "agent follow-up";
  return context.createNotification({
    recipientPersonId,
    audience,
    title,
    body:
      typeof input.message === "string"
        ? input.message
        : `Agent follow-up: ${finding}`,
    sourceType: targetType,
    sourceId: targetId,
    idempotencyKey:
      typeof input.idempotencyKey === "string" ? input.idempotencyKey : undefined,
  });
}

function actionIdOf(input: Record<string, unknown>): string {
  return typeof input.actionId === "string"
    ? input.actionId
    : typeof input.finding === "string"
      ? input.finding.slice(0, 48)
      : randomUUID();
}

export function createDefaultTools(): AgentTool[] {
  return [
    {
      name: "record_finding",
      riskTier: "T0",
      access: "READ",
      description: "Record a read-only finding for review.",
      async execute(input) {
        return { recorded: true, finding: input.finding };
      },
    },
    {
      name: "advance_cycle",
      riskTier: "T2",
      access: "WRITE",
      description:
        "Advance an evaluation cycle to the next pipeline stage via the state machine.",
      async execute(input, context) {
        const cycleId = input.cycleId;
        const status = input.status;
        if (typeof cycleId !== "string" || typeof status !== "string") {
          throw new Error("ADVANCE_CYCLE_FIELDS_REQUIRED");
        }
        // D-01 红线：Agent 不得自动定案/结算——只允许推进到人工评审阶段。
        const AGENT_ALLOWED_TARGETS = new Set([
          "AI_PRE_REVIEW",
          "HUMAN_REVIEW",
        ]);
        if (!AGENT_ALLOWED_TARGETS.has(status)) {
          throw new Error(
            `AGENT_CYCLE_ADVANCE_FORBIDDEN: ${status} requires a human decision`,
          );
        }
        return context.advanceEvaluationCycle(
          cycleId,
          status,
          typeof input.reason === "string" ? input.reason : undefined,
        );
      },
    },
    {
      name: "create_todo",
      riskTier: "T1",
      access: "WRITE",
      description:
        "Create a persistent follow-up todo (assignee, dueAt, linked target). Idempotent per idempotencyKey.",
      contract: {
        scope: "agent_todos",
        sideEffect: true,
        timeoutMs: 5_000,
        idempotent: true,
        retries: 1,
        // NPV2-021：后置条件——待办必须真实存在且 OPEN，否则动作判失败。
        verifier: async (input, output, context) => {
          const todoId =
            typeof (output as { todoId?: unknown })?.todoId === "string"
              ? ((output as { todoId: string }).todoId)
              : "";
          if (!todoId) return false;
          const todos = await context.listAgentTodos();
          const todo = todos.find((candidate) => candidate.id === todoId);
          return Boolean(todo && todo.status === "OPEN");
        },
      },
      async execute(input, context, toolContext) {
        const title = typeof input.title === "string" ? input.title : "";
        const assigneePersonId =
          typeof input.assigneePersonId === "string"
            ? input.assigneePersonId
            : "";
        if (!title || !assigneePersonId) {
          throw new Error("CREATE_TODO_FIELDS_REQUIRED");
        }
        // NPV2-020：幂等键缺省 = 任务+工具+目标，重复调用不重复创建。
        const idempotencyKey =
          typeof input.idempotencyKey === "string" && input.idempotencyKey
            ? input.idempotencyKey
            : `${toolContext?.taskId ?? "manual"}:${actionIdOf(input)}:create_todo`;
        const todo = await context.upsertAgentTodo({
          title,
          detail:
            typeof input.detail === "string" ? input.detail : undefined,
          assigneePersonId,
          dueAt: typeof input.dueAt === "string" ? input.dueAt : undefined,
          targetType:
            typeof input.targetType === "string"
              ? input.targetType
              : undefined,
          targetId: typeof input.targetId === "string" ? input.targetId : undefined,
          sourceType: "AGENT_TASK",
          sourceId: toolContext?.taskId ?? "manual",
          idempotencyKey,
        });
        return { todoId: todo.id, status: todo.status, targetId: input.targetId ?? null };
      },
    },
    {
      name: "request_evidence",
      riskTier: "T1",
      access: "WRITE",
      description: "Ask the responsible person to supply missing evidence.",
      async execute(input, context) {
        return notify(context, input, "EVIDENCE");
      },
    },
    {
      name: "record_data_quality_issue",
      riskTier: "T1",
      access: "WRITE",
      description: "Persist a data-quality issue for follow-up.",
      async execute(input, context) {
        const objectType = input.objectType;
        const objectId = input.objectId;
        const issueCode = input.issueCode;
        const severity = input.severity;
        if (
          typeof objectType !== "string" ||
          typeof objectId !== "string" ||
          typeof issueCode !== "string" ||
          (severity !== "INFO" &&
            severity !== "WARNING" &&
            severity !== "BLOCKING")
        ) {
          throw new Error("DATA_QUALITY_ISSUE_FIELDS_REQUIRED");
        }
        return context.createDataQualityIssue({
          objectType,
          objectId,
          issueCode,
          severity,
          details:
            input.details && typeof input.details === "object"
              ? (input.details as Record<string, unknown>)
              : {},
        });
      },
    },
    {
      name: "create_evaluation_draft",
      riskTier: "T1",
      access: "WRITE",
      description:
        "Create an evidence-bound evaluation draft for human review; never a decision.",
      async execute(input, context, execution) {
        const cycleId = input.cycleId;
        const personId = input.personId;
        const evidenceSnapshotHash = input.evidenceSnapshotHash;
        if (
          typeof cycleId !== "string" ||
          typeof personId !== "string" ||
          typeof evidenceSnapshotHash !== "string"
        ) {
          throw new Error("EVALUATION_DRAFT_FIELDS_REQUIRED");
        }
        return context.createEvaluationDraft({
          cycleId,
          personId,
          generatedByType: "AGENT",
          agentTaskId: execution?.taskId,
          evidenceSnapshotHash,
          draftPayload:
            input.draftPayload && typeof input.draftPayload === "object"
              ? (input.draftPayload as Record<string, unknown>)
              : {},
          strengths: Array.isArray(input.strengths)
            ? input.strengths.filter(
                (value): value is string => typeof value === "string",
              )
            : [],
          counterEvidence: Array.isArray(input.counterEvidence)
            ? input.counterEvidence.filter(
                (value): value is string => typeof value === "string",
              )
            : [],
          missingInformation: Array.isArray(input.missingInformation)
            ? input.missingInformation.filter(
                (value): value is string => typeof value === "string",
              )
            : [],
          uncertainty:
            input.uncertainty && typeof input.uncertainty === "object"
              ? (input.uncertainty as Record<string, unknown>)
              : {},
        });
      },
    },
    {
      name: "notify_owner",
      riskTier: "T1",
      access: "WRITE",
      description: "Notify the work-package owner or manager.",
      async execute(input, context) {
        return notify(context, input, "OWNER");
      },
    },
    {
      name: "notify_finance",
      riskTier: "T1",
      access: "WRITE",
      description: "Notify finance/settlement owner.",
      async execute(input, context) {
        return notify(context, input, "FINANCE");
      },
    },
    {
      name: "escalate",
      riskTier: "T2",
      access: "WRITE",
      description: "Escalate a blocking issue to a manager or review queue.",
      async execute(input, context) {
        return notify(context, input, "MANAGER");
      },
    },
    {
      name: "publish_policy",
      riskTier: "T3",
      access: "WRITE",
      description:
        "Publish a policy version. Must be approved by an authorized human.",
      async execute(input, context, execution) {
        if (!execution?.approvedBy) {
          throw new Error(
            "POLICY_PUBLISH_REQUIRES_HUMAN_APPROVAL: publish_policy can only run through an approved T3 action",
          );
        }
        const policy = input.policy as PolicyDefinition | undefined;
        if (!policy || typeof policy !== "object" || !policy.code) {
          throw new Error("POLICY_DEFINITION_REQUIRED");
        }
        const policyVersionId =
          typeof input.policyVersionId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            input.policyVersionId,
          )
            ? input.policyVersionId
            : undefined;
        const effectiveFrom =
          typeof input.effectiveFrom === "string"
            ? input.effectiveFrom
            : new Date().toISOString();
        const applicability = input.applicability;
        if (!applicability || typeof applicability !== "object") {
          throw new Error("POLICY_APPLICABILITY_REQUIRED");
        }
        return context.publishPolicy({
          policy,
          policyVersionId,
          effectiveFrom,
          approvedBy: execution.approvedBy,
          applicability: applicability as PolicyApplicability,
        });
      },
    },
  ];
}
