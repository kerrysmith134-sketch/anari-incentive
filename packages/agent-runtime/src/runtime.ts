import { randomUUID } from "node:crypto";
import { AgentTaskCasError } from "./types.js";
import { sha256 } from "@anari/policy-dsl";
import type {
  AgentAction,
  AgentStep,
  AgentStepKind,
  AgentStepStatus,
  ToolInvocationRecord,
  AgentActionResult,
  AgentAuditEntry,
  AgentContext,
  AgentFinding,
  AgentSkill,
  AgentTask,
  AgentTaskRepository,
  AgentStepRepository,
  AgentTaskStatus,
  AgentTool,
  RiskTier,
  TriggerType,
} from "./types.js";

const RISK_ORDER: Record<RiskTier, number> = {
  T0: 0,
  T1: 1,
  T2: 2,
  T3: 3,
};

function now(): string {
  return new Date().toISOString();
}

function rank(tier: RiskTier): number {
  return RISK_ORDER[tier];
}

export class AgentRuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AgentRuntimeError";
  }
}

export interface EnqueueAgentTaskInput {
  tenantId: string;
  agentType: string;
  triggerType: TriggerType;
  triggerRef?: string;
  input?: Record<string, unknown>;
  idempotencyKey: string;
  correlationId?: string;
  riskTier?: RiskTier;
  actorRole?: "READER" | "ACTOR";
}

export interface AgentRuntimeOptions {
  /** Actions at or above this tier require human approval. Defaults to T3. */
  requireApprovalAtOrAbove?: RiskTier;
  actor?: string;
  /**
   * READER runtimes may observe/draft but cannot execute WRITE tools. ACTOR
   * runtimes may execute; BOTH keeps the legacy behaviour.
   */
  role?: "READER" | "ACTOR" | "BOTH";
  /** Optional durable adapter; omitted for tests and local in-memory use. */
  repository?: AgentTaskRepository;
  /** NPV2-019：步骤/工具调用持久化（可选；缺省存内存供检查）。 */
  stepRepository?: AgentStepRepository;
}

export interface RetryFailedOptions {
  maxAttempts?: number;
  /** Do not retry a task updated more recently than this. */
  minAgeMs?: number;
  /**
   * false 时只把 FAILED 复位为 RETRY_PENDING（READY），交由 Dispatcher
   * claim 执行——多租户模式避免与 dispatcher 双执行。
   */
  execute?: boolean;
}

/**
 * Proactive agent runtime.
 *
 * The runtime is deliberately separate from the policy engine:
 * - skills observe business state and produce findings;
 * - findings become typed actions with risk tiers;
 * - low-risk actions may execute automatically;
 * - high-impact actions wait for an authorized human;
 * - every step is audited and idempotent.
 *
 * No skill can write a formal amount, publish a policy or lock a settlement;
 * those actions are T3 and must be approved.
 */
export class AgentRuntime {
  private readonly tasks = new Map<string, AgentTask>();
  /** NPV2-019：内存步骤/工具记录（无 stepRepository 时供检查）。 */
  private readonly steps = new Map<string, AgentStep>();
  private readonly toolInvocations = new Map<string, ToolInvocationRecord>();
  private stepCounter = 0;
  private readonly byIdempotency = new Map<string, string>();
  private readonly audit: AgentAuditEntry[] = [];
  private loaded = false;
  private loading?: Promise<void>;
  /** Serialize CAS writes and lease mutations per task within this process. */
  private readonly taskMutationTails = new Map<string, Promise<void>>();
  private readonly leasedTaskOwners = new Map<string, string>();
  private readonly leasedTaskDurations = new Map<string, number>();
  private readonly lostLeaseTasks = new Set<string>();
  private readonly activeToolControllers = new Map<string, AbortController>();

  private markLeaseLost(taskId: string, detail: string): void {
    this.lostLeaseTasks.add(taskId);
    const controller = this.activeToolControllers.get(taskId);
    controller?.abort(
      new AgentRuntimeError("AGENT_TASK_LEASE_LOST", detail),
    );
  }

  private async assertLeaseForTool(taskId: string): Promise<void> {
    const workerId = this.leasedTaskOwners.get(taskId);
    if (!workerId) return; // Direct, CAS-protected API action.
    if (this.lostLeaseTasks.has(taskId)) {
      throw new AgentRuntimeError(
        "AGENT_TASK_LEASE_LOST",
        "worker lease was already lost",
      );
    }
    const leaseMs = this.leasedTaskDurations.get(taskId) ?? 300_000;
    try {
      const renewed = await this.renewTaskLease({ taskId, workerId, leaseMs });
      if (renewed) return;
      this.markLeaseLost(taskId, "lease ownership could not be renewed");
    } catch (error) {
      this.markLeaseLost(taskId, `lease renewal failed: ${String(error)}`);
    }
    throw new AgentRuntimeError(
      "AGENT_TASK_LEASE_LOST",
      "worker no longer owns the task lease; tool execution was stopped",
    );
  }

  private async withTaskMutation<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.taskMutationTails.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => gate, () => gate);
    this.taskMutationTails.set(taskId, queued);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.taskMutationTails.get(taskId) === queued) this.taskMutationTails.delete(taskId);
    }
  }

  constructor(
    private readonly context: AgentContext,
    private readonly tools: AgentTool[],
    private readonly skills: Record<string, AgentSkill>,
    private readonly options: AgentRuntimeOptions = {},
  ) {}

  private async ensureLoaded(): Promise<void> {
    if (this.loaded || !this.options.repository) {
      this.loaded = true;
      return;
    }
    if (!this.loading) {
      this.loading = this.options.repository.load().then(({ tasks, audit }) => {
        for (const task of tasks) {
          this.tasks.set(task.id, task);
          this.byIdempotency.set(
            `${task.tenantId}:${task.idempotencyKey}`,
            task.id,
          );
        }
        this.audit.push(...audit);
        this.loaded = true;
      });
    }
    await this.loading;
  }

  private async persist(task: AgentTask): Promise<void> {
    if (this.options.repository) {
      await this.withTaskMutation(task.id, () => this.options.repository!.saveTask(task));
    }
  }

  private async recordAudit(entry: AgentAuditEntry): Promise<void> {
    this.audit.push(entry);
    if (this.options.repository) {
      await this.options.repository.appendAudit(entry);
    }
  }

  async enqueue(input: EnqueueAgentTaskInput): Promise<AgentTask> {
    await this.ensureLoaded();
    const key = `${input.tenantId}:${input.idempotencyKey}`;
    const existingId = this.byIdempotency.get(key);
    if (existingId) return this.get(existingId);

    const task: AgentTask = {
      id: randomUUID(),
      tenantId: input.tenantId,
      agentType: input.agentType,
      triggerType: input.triggerType,
      triggerRef: input.triggerRef,
      status: "QUEUED",
      riskTier: input.riskTier ?? "T1",
      actorRole: input.actorRole,
      input: input.input ?? {},
      findings: [],
      actions: [],
      results: [],
      attempts: 0,
      version: 1,
      idempotencyKey: input.idempotencyKey,
      correlationId: input.correlationId ?? randomUUID(),
      createdAt: now(),
      updatedAt: now(),
    };
    this.tasks.set(task.id, task);
    this.byIdempotency.set(key, task.id);
    await this.persist(task);
    await this.recordAudit({
      taskId: task.id,
      actor: this.options.actor ?? "system",
      at: now(),
      detail: `enqueued ${task.agentType}`,
    });
    return task;
  }

  private hashOf(value: unknown): string {
    return sha256(value);
  }

  /** NPV2-019：开启一个步骤（持久化或内存）。 */
  private async beginStep(
    task: AgentTask,
    kind: AgentStepKind,
    input?: unknown,
  ): Promise<AgentStep> {
    const timestamp = now();
    const step: AgentStep = {
      id: randomUUID(),
      tenantId: task.tenantId,
      taskId: task.id,
      stepIndex: this.stepCounter++,
      kind,
      status: "RUNNING",
      inputHash: input === undefined ? undefined : this.hashOf(input),
      attempts: 1,
      executedBy: this.options.actor ?? "system",
      startedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    if (this.options.stepRepository) {
      await this.options.stepRepository.appendStep(step);
    } else {
      this.steps.set(step.id, step);
    }
    return step;
  }

  private async finishStep(
    step: AgentStep,
    status: AgentStepStatus,
    output?: unknown,
    error?: string,
  ): Promise<void> {
    const finishedAt = now();
    step.status = status;
    step.outputHash = output === undefined ? undefined : this.hashOf(output);
    step.error = error;
    step.finishedAt = finishedAt;
    step.durationMs =
      step.startedAt ? Date.parse(finishedAt) - Date.parse(step.startedAt) : 0;
    step.updatedAt = finishedAt;
    if (this.options.stepRepository) {
      await this.options.stepRepository.updateStep({
        stepId: step.id,
        status,
        outputHash: step.outputHash,
        error,
        executedBy: step.executedBy,
        durationMs: step.durationMs,
      });
    } else {
      this.steps.set(step.id, step);
    }
  }

  /** NPV2-019：记录一次工具调用（输入哈希先落，输出哈希后补）。 */
  private async beginToolInvocation(
    task: AgentTask,
    action: AgentAction,
  ): Promise<ToolInvocationRecord> {
    const record: ToolInvocationRecord = {
      id: randomUUID(),
      tenantId: task.tenantId,
      taskId: task.id,
      actionId: action.id,
      tool: action.tool,
      riskTier: action.riskTier,
      status: "PENDING",
      inputHash: this.hashOf({
        tool: action.tool,
        payload: action.payload,
        targetType: action.targetType,
        targetId: action.targetId,
      }),
      retries: 0,
      executedBy: this.options.actor ?? "system",
      createdAt: now(),
    };
    if (this.options.stepRepository) {
      await this.options.stepRepository.recordToolInvocation(record);
    } else {
      this.toolInvocations.set(record.id, record);
    }
    return record;
  }

  private async finishToolInvocation(
    record: ToolInvocationRecord,
    status: ToolInvocationRecord["status"],
    output?: unknown,
    error?: string,
  ): Promise<void> {
    record.status = status;
    record.outputHash = output === undefined ? undefined : this.hashOf(output);
    record.error = error;
    record.durationMs =
      Date.parse(now()) - Date.parse(record.createdAt);
    if (this.options.stepRepository) {
      await this.options.stepRepository.updateToolInvocation({
        invocationId: record.id,
        status,
        outputHash: record.outputHash,
        retries: record.retries,
        error,
        executedBy: record.executedBy,
        durationMs: record.durationMs,
      });
    } else {
      this.toolInvocations.set(record.id, record);
    }
  }

  /** NPV2-019：步骤/工具记录查询（重启后检查用）。 */
  async getSteps(taskId: string): Promise<AgentStep[]> {
    if (this.options.stepRepository) {
      return this.options.stepRepository.listSteps(taskId);
    }
    return [...this.steps.values()]
      .filter((step) => step.taskId === taskId)
      .sort((a, b) => a.stepIndex - b.stepIndex);
  }

  async getToolInvocations(taskId: string): Promise<ToolInvocationRecord[]> {
    if (this.options.stepRepository) {
      return this.options.stepRepository.listToolInvocations(taskId);
    }
    return [...this.toolInvocations.values()].filter(
      (record) => record.taskId === taskId,
    );
  }

  /** NPV2-019：重启恢复——把该任务残留的 RUNNING 步骤复位为 PENDING。 */
  async resumeInterruptedSteps(taskId: string): Promise<number> {
    if (this.options.stepRepository) {
      return this.options.stepRepository.resetInterruptedSteps(taskId);
    }
    let reset = 0;
    for (const step of this.steps.values()) {
      if (step.taskId !== taskId || step.status !== "RUNNING") continue;
      step.status = "PENDING";
      step.updatedAt = now();
      this.steps.set(step.id, step);
      reset += 1;
    }
    return reset;
  }

  async run(taskId: string): Promise<AgentTask> {
    const task = await this.get(taskId);
    if (task.status === "SUCCEEDED" || task.status === "WAITING_APPROVAL") {
      return task;
    }
    // NPV2-018：只有 READY 状态可执行；RUNNING 由租约持有者独占。
    if (task.status !== "QUEUED" && task.status !== "RETRY_PENDING") {
      throw new AgentRuntimeError(
        "AGENT_TASK_NOT_CLAIMABLE",
        `task ${taskId} is ${task.status} and cannot be started`,
      );
    }
    task.status = "RUNNING";
    task.attempts += 1;
    task.updatedAt = now();
    await this.persist(task);

    const skill = this.skills[task.agentType];
    if (!skill) {
      task.status = "FAILED";
      task.output = { error: `unknown agent type: ${task.agentType}` };
      task.updatedAt = now();
      await this.persist(task);
      return task;
    }
    try {
      const observeStep = await this.beginStep(task, "OBSERVE", task.input);
      const findings = await skill.observe(this.context, task.input);
      await this.finishStep(observeStep, "SUCCEEDED", findings);

      const planStep = await this.beginStep(task, "PLAN", findings);
      const actions = findings.flatMap((finding) =>
        skill.plan(finding, task.input),
      );
      await this.finishStep(planStep, "SUCCEEDED", actions);
      task.findings = findings;
      task.actions = actions;
      task.riskTier = actions.reduce(
        (highest, action) =>
          rank(action.riskTier) > rank(highest) ? action.riskTier : highest,
        task.riskTier,
      );

      for (const action of actions) {
        const needsApproval =
          action.requiresApproval ||
          rank(action.riskTier) >=
            rank(this.options.requireApprovalAtOrAbove ?? "T3");
        if (needsApproval) {
          task.results.push({
            actionId: action.id,
            status: "PENDING_APPROVAL",
          });
          continue;
        }
        task.results.push(await this.execute(task, action));
        if (this.lostLeaseTasks.has(task.id)) break;
      }

      // NP-013：被拒绝（REJECTED）的工具动作不能算成功——任务应失败，
      // 让重试/运维队列看到真实结果。
      if (this.lostLeaseTasks.has(task.id)) {
        const invocations = await this.getToolInvocations(task.id);
        const uncertain = invocations.some((invocation) => invocation.status !== "REJECTED");
        if (uncertain) {
          task.status = "BLOCKED";
          task.output = {
            recoveryState: "LEASE_LOST_ACTION_OUTCOME_REQUIRES_RECONCILIATION",
            recoveryErrorCode: "AGENT_TASK_LEASE_LOST",
            requiresHumanReconciliation: true,
          };
        } else if (task.results.some((result) => result.status === "PENDING_APPROVAL")) {
          task.status = "WAITING_APPROVAL";
          task.output = { findings: findings.length, actions: actions.length };
        } else {
          task.status = "FAILED";
          task.output = { error: "AGENT_TASK_LEASE_LOST_BEFORE_TOOL_EXECUTION" };
        }
      } else {
        task.status = task.results.some(
          (result) => result.status === "PENDING_APPROVAL",
        )
          ? "WAITING_APPROVAL"
          : task.results.some(
                (result) =>
                  result.status === "FAILED" || result.status === "REJECTED",
              )
            ? "FAILED"
            : "SUCCEEDED";
        task.output = {
          findings: findings.length,
          actions: actions.length,
          executed: task.results.filter((r) => r.status === "EXECUTED").length,
        };
      }
    } catch (error) {
      if (this.lostLeaseTasks.has(task.id)) {
        const invocations = await this.getToolInvocations(task.id);
        const uncertain = invocations.some((invocation) => invocation.status !== "REJECTED");
        task.status = uncertain ? "BLOCKED" : "FAILED";
        task.output = uncertain
          ? {
              error: String(error),
              recoveryState: "LEASE_LOST_ACTION_OUTCOME_REQUIRES_RECONCILIATION",
              recoveryErrorCode: "AGENT_TASK_LEASE_LOST",
              requiresHumanReconciliation: true,
            }
          : { error: "AGENT_TASK_LEASE_LOST_BEFORE_TOOL_EXECUTION" };
      } else {
        task.status = "FAILED";
        task.output = { error: String(error) };
      }
      await this.recordAudit({
        taskId: task.id,
        actor: this.options.actor ?? "system",
        at: now(),
        detail: `failed: ${String(error)}`,
      });
    }
    task.updatedAt = now();
    await this.persist(task);
    return task;
  }

  // ------------------------------------------------------------------
  // NPV2-018：任务执行权协议（DB claim / lease / CAS）。
  // 有 repository 时走 SQL（FOR UPDATE SKIP LOCKED + 版本检查）；
  // 无 repository（进程内单 worker）时在 Map 上实现同语义 CAS。
  // ------------------------------------------------------------------

  async claimNextReadyTask(
    input: { workerId: string; leaseMs: number },
  ): Promise<AgentTask | undefined> {
    if (this.options.repository) {
      await this.ensureLoaded();
      const claimed = await this.options.repository.claimNextReadyTask(input);
      if (!claimed) return undefined;
      const local = this.tasks.get(claimed.id);
      if (local) Object.assign(local, claimed);
      else this.tasks.set(claimed.id, claimed);
      return local ?? claimed;
    }
    await this.ensureLoaded();
    const nowMs = Date.now();
    const candidate = [...this.tasks.values()]
      .filter(
        (task) =>
          (task.status === "QUEUED" || task.status === "RETRY_PENDING") &&
          (!task.leaseUntil || new Date(task.leaseUntil).getTime() < nowMs),
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))[0];
    if (!candidate) return undefined;
    candidate.leaseOwner = input.workerId;
    candidate.leaseUntil = new Date(nowMs + input.leaseMs).toISOString();
    candidate.version += 1;
    candidate.updatedAt = now();
    await this.persist(candidate);
    return candidate;
  }

  async renewTaskLease(input: {
    taskId: string;
    workerId: string;
    leaseMs: number;
  }): Promise<boolean> {
    if (this.options.repository) {
      return this.withTaskMutation(input.taskId, async () => {
        const renewed = await this.options.repository!.renewTaskLease(input);
        if (renewed) {
          const task = this.tasks.get(input.taskId);
          if (task) {
            task.version += 1;
            task.leaseUntil = new Date(Date.now() + input.leaseMs).toISOString();
            task.updatedAt = now();
          }
        }
        return renewed;
      });
    }
    await this.ensureLoaded();
    const task = this.tasks.get(input.taskId);
    if (!task || task.leaseOwner !== input.workerId) return false;
    task.leaseUntil = new Date(Date.now() + input.leaseMs).toISOString();
    task.version += 1;
    task.updatedAt = now();
    await this.persist(task);
    return true;
  }

  async releaseTaskLease(input: {
    taskId: string;
    workerId: string;
  }): Promise<boolean> {
    if (this.options.repository) {
      return this.withTaskMutation(input.taskId, async () => {
        const released = await this.options.repository!.releaseTaskLease(input);
        if (released) {
          const task = this.tasks.get(input.taskId);
          if (task) {
            task.version += 1;
            task.leaseOwner = undefined;
            task.leaseUntil = undefined;
            task.updatedAt = now();
          }
        }
        return released;
      });
    }
    await this.ensureLoaded();
    const task = this.tasks.get(input.taskId);
    if (!task || task.leaseOwner !== input.workerId) return false;
    task.leaseOwner = undefined;
    task.leaseUntil = undefined;
    task.version += 1;
    task.updatedAt = now();
    await this.persist(task);
    return true;
  }

  async recoverExpiredLeases(): Promise<number> {
    if (this.options.repository) {
      await this.ensureLoaded();
      const recovered = await this.options.repository.recoverExpiredLeases();
      if (recovered > 0) {
        // Repository recovery mutates the durable rows outside this runtime's
        // task objects. Reload the authoritative snapshot so callers never
        // observe stale lease owners/status after recovery.
        const snapshot = await this.options.repository.load();
        this.tasks.clear();
        for (const task of snapshot.tasks) this.tasks.set(task.id, task);
        this.audit.splice(0, this.audit.length, ...snapshot.audit);
      }
      return recovered;
    }
    await this.ensureLoaded();
    const nowMs = Date.now();
    let recovered = 0;
    for (const task of this.tasks.values()) {
      const leaseExpired = Boolean(task.leaseUntil && new Date(task.leaseUntil).getTime() < nowMs);
      const orphanedRunning =
        task.status === "RUNNING" &&
        !task.leaseUntil &&
        nowMs - Date.parse(task.updatedAt) >= 15 * 60 * 1000;
      if (!leaseExpired && !orphanedRunning) continue;
      const invocations = await this.getToolInvocations(task.id);
      const uncertainInvocations = invocations.filter((invocation) => invocation.status !== "REJECTED");
      if (uncertainInvocations.length > 0) {
        task.status = "BLOCKED";
        task.output = {
          ...(task.output ?? {}),
          recoveryState: "ACTION_OUTCOME_UNKNOWN",
          recoveryErrorCode: "AGENT_ACTION_OUTCOME_UNKNOWN",
          requiresHumanReconciliation: true,
          unresolvedToolInvocationCount: uncertainInvocations.length,
        };
      } else if (task.status === "RUNNING" && task.approvedBy) {
        task.status = "WAITING_APPROVAL";
        task.approvedBy = undefined;
        task.approvedAt = undefined;
      } else if (task.status === "RUNNING") {
        task.status = "QUEUED";
      }
      task.leaseOwner = undefined;
      task.leaseUntil = undefined;
      task.version += 1;
      task.updatedAt = now();
      await this.persist(task);
      recovered += 1;
    }
    return recovered;
  }

  /**
   * Worker 编排：领取一个就绪任务（租约）→ 执行 → 交还租约。
   * 两个 worker 竞争同一任务时，输家 claim 返回 undefined。
   */
  async runClaimed(
    workerId: string,
    leaseMs = 300_000,
  ): Promise<AgentTask | undefined> {
    const claimed = await this.claimNextReadyTask({ workerId, leaseMs });
    if (!claimed) return undefined;
    const local = this.tasks.get(claimed.id);
    if (local) Object.assign(local, claimed);
    else this.tasks.set(claimed.id, claimed);

    this.leasedTaskOwners.set(claimed.id, workerId);
    this.leasedTaskDurations.set(claimed.id, leaseMs);
    this.lostLeaseTasks.delete(claimed.id);

    const renewEveryMs = Math.max(1_000, Math.floor(leaseMs / 3));
    let renewalInFlight: Promise<void> | undefined;
    const renewalTimer = setInterval(() => {
      if (renewalInFlight || this.lostLeaseTasks.has(claimed.id)) return;
      renewalInFlight = this.renewTaskLease({ taskId: claimed.id, workerId, leaseMs })
        .then((renewed) => {
          if (!renewed) {
            this.markLeaseLost(claimed.id, "periodic lease renewal returned false");
            console.error("[agent-runtime] task lease lost", { taskId: claimed.id, workerId });
          }
        })
        .catch((error) => {
          this.markLeaseLost(claimed.id, `periodic lease renewal failed: ${String(error)}`);
          console.error("[agent-runtime] task lease renewal failed", {
            taskId: claimed.id, workerId, error: String(error),
          });
        })
        .finally(() => { renewalInFlight = undefined; });
    }, renewEveryMs);

    try {
      return await this.run(claimed.id);
    } finally {
      clearInterval(renewalTimer);
      if (renewalInFlight) await renewalInFlight;
      try {
        await this.releaseTaskLease({ taskId: claimed.id, workerId });
      } finally {
        this.leasedTaskOwners.delete(claimed.id);
        this.leasedTaskDurations.delete(claimed.id);
        this.activeToolControllers.delete(claimed.id);
        this.lostLeaseTasks.delete(claimed.id);
      }
    }
  }

  /**
   * Retries failed tasks that did not execute any action. A task with an
   * EXECUTED action is never retried automatically: a partial side effect
   * needs a human decision. After `maxAttempts`, the task is marked as
   * dead-lettered and left FAILED for the admin queue.
   */
  async retryFailed(options: RetryFailedOptions = {}): Promise<AgentTask[]> {
    await this.ensureLoaded();
    const maxAttempts = options.maxAttempts ?? 3;
    const threshold = Date.now() - (options.minAgeMs ?? 60_000);
    const retried: AgentTask[] = [];

    for (const task of [...this.tasks.values()]) {
      if (task.status !== "FAILED") continue;
      const invocations = await this.getToolInvocations(task.id);
      const uncertainWrite = invocations.some((invocation) => {
        if (invocation.status === "REJECTED") return false;
        const tool = this.tools.find((candidate) => candidate.name === invocation.tool);
        return !tool || tool.access === "WRITE";
      });
      if (uncertainWrite) {
        task.status = "BLOCKED";
        task.output = {
          ...(task.output ?? {}),
          recoveryState: "WRITE_ACTION_OUTCOME_REQUIRES_RECONCILIATION",
          recoveryErrorCode: "AGENT_ACTION_OUTCOME_UNKNOWN",
          requiresHumanReconciliation: true,
        };
        task.updatedAt = now();
        await this.persist(task);
        continue;
      }
      if (task.results.some((result) => result.status === "EXECUTED")) continue;
      if (task.attempts >= maxAttempts) {
        if (!task.output?.deadLettered) {
          task.output = { ...(task.output ?? {}), deadLettered: true };
          task.updatedAt = now();
          await this.persist(task);
        }
        continue;
      }
      if (new Date(task.updatedAt).getTime() > threshold) continue;
      // NPV2-018：FAILED → RETRY_PENDING（READY 态）才能被重新领取执行。
      task.status = "RETRY_PENDING";
      task.updatedAt = now();
      await this.persist(task);
      if (options.execute === false) {
        retried.push(task);
        continue;
      }
      retried.push(await this.run(task.id));
    }
    return retried;
  }

  async approve(
    taskId: string,
    actionId: string,
    approverPersonId: string,
  ): Promise<AgentTask> {
    const task = await this.get(taskId);
    if (task.status !== "WAITING_APPROVAL") {
      throw new AgentRuntimeError(
        "AGENT_TASK_NOT_WAITING",
        `task ${taskId} is not waiting for approval`,
      );
    }
    const action = task.actions.find((candidate) => candidate.id === actionId);
    const result = task.results.find((candidate) => candidate.actionId === actionId);
    if (!action || !result || result.status !== "PENDING_APPROVAL") {
      throw new AgentRuntimeError(
        "AGENT_ACTION_NOT_PENDING",
        `action ${actionId} is not pending approval`,
      );
    }
    task.status = "RUNNING";
    task.approvedBy = approverPersonId;
    task.approvedAt = now();
    task.updatedAt = now();
    await this.persist(task);

    const executed = await this.execute(task, action, approverPersonId);
    Object.assign(result, executed);
    await this.recordAudit({
      taskId: task.id,
      actionId,
      tool: action.tool,
      actor: approverPersonId,
      at: now(),
      detail: `approved and executed ${action.tool}`,
    });
    task.status = task.results.every(
      (candidate) =>
        candidate.status === "EXECUTED" || candidate.status === "REJECTED",
    )
      ? task.results.some((candidate) => candidate.status === "REJECTED")
        ? "BLOCKED"
        : "SUCCEEDED"
      : "WAITING_APPROVAL";
    task.updatedAt = now();
    await this.persist(task);
    return task;
  }

  async reject(
    taskId: string,
    actionId: string,
    approverPersonId: string,
    reason: string,
  ): Promise<AgentTask> {
    const task = await this.get(taskId);
    const result = task.results.find((candidate) => candidate.actionId === actionId);
    if (!result || result.status !== "PENDING_APPROVAL") {
      throw new AgentRuntimeError(
        "AGENT_ACTION_NOT_PENDING",
        `action ${actionId} is not pending approval`,
      );
    }
    result.status = "REJECTED";
    result.error = reason;
    task.status = "BLOCKED";
    task.approvedBy = approverPersonId;
    task.approvedAt = now();
    task.updatedAt = now();
    await this.recordAudit({
      taskId,
      actionId,
      actor: approverPersonId,
      at: now(),
      detail: `rejected: ${reason}`,
    });
    await this.persist(task);
    return task;
  }

  async get(taskId: string): Promise<AgentTask> {
    await this.ensureLoaded();
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new AgentRuntimeError(
        "AGENT_TASK_NOT_FOUND",
        `agent task ${taskId} not found`,
      );
    }
    return task;
  }

  async list(): Promise<AgentTask[]> {
    await this.ensureLoaded();
    return [...this.tasks.values()].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
  }

  async auditLog(): Promise<AgentAuditEntry[]> {
    await this.ensureLoaded();
    return [...this.audit];
  }

  private async execute(
    task: AgentTask,
    action: AgentAction,
    approvedBy?: string,
  ): Promise<AgentActionResult> {
    const tool = this.tools.find((candidate) => candidate.name === action.tool);
    if (!tool) {
      return {
        actionId: action.id,
        status: "FAILED",
        error: `unknown tool: ${action.tool}`,
      };
    }
    const readerRole =
      task.actorRole === "READER" ||
      (!task.actorRole && this.options.role === "READER");
    if (readerRole && tool.access === "WRITE") {
      this.audit.push({
        taskId: task.id,
        actionId: action.id,
        tool: action.tool,
        actor: this.options.actor ?? "system",
        at: now(),
        detail: `blocked write tool in READER role: ${action.tool}`,
      });
      const rejected = await this.beginToolInvocation(task, action);
      await this.finishToolInvocation(
        rejected,
        "REJECTED",
        undefined,
        "READER_ROLE_CANNOT_WRITE",
      );
      return {
        actionId: action.id,
        status: "REJECTED",
        error: "READER_ROLE_CANNOT_WRITE",
      };
    }
    await this.assertLeaseForTool(task.id);
    const invocation = await this.beginToolInvocation(task, action);
    const contract = tool.contract ?? {};
    const toolInput = {
      ...action.payload,
      actionId: action.id,
      idempotencyKey:
        typeof action.payload.idempotencyKey === "string"
          ? action.payload.idempotencyKey
          : `${task.id}:${action.id}:${action.tool}`,
      targetType: action.targetType,
      targetId: action.targetId,
    };
    const toolExecutionContext = {
      taskId: task.id,
      actor:
        approvedBy ?? task.approvedBy ?? this.options.actor ?? "system",
      approvedBy,
    };
    const retryBudget =
      tool.access === "READ" || contract.idempotent === true
        ? contract.retries ?? 0
        : 0;
    let attemptsLeft = 1 + retryBudget;
    let lastError = "";
    while (attemptsLeft > 0) {
      attemptsLeft -= 1;
      // NP-014：超时用 AbortController 取消——signal 透传给工具，
      // 定时器在 finally 中清理（不再泄漏事件循环）。
      const abortController = new AbortController();
      this.activeToolControllers.set(task.id, abortController);
      let abortListener: (() => void) | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const toolPromise = tool.execute(
          toolInput,
          this.context,
          toolExecutionContext,
          abortController.signal,
        );
        const aborted = new Promise<never>((_, reject) => {
          abortListener = () => {
            const reason = abortController.signal.reason;
            reject(
              reason instanceof Error
                ? reason
                : new AgentRuntimeError(
                    "AGENT_TASK_LEASE_LOST",
                    "tool execution aborted because the task lease was lost",
                  ),
            );
          };
          if (abortController.signal.aborted) abortListener();
          else abortController.signal.addEventListener("abort", abortListener, { once: true });
        });
        const races: Promise<unknown>[] = [toolPromise, aborted];
        if (contract.timeoutMs !== undefined) {
          races.push(
            new Promise<never>((_, reject) => {
              timeoutTimer = setTimeout(() => {
                const timeoutError = new AgentRuntimeError(
                  "TOOL_TIMEOUT",
                  `tool ${action.tool} exceeded ${contract.timeoutMs}ms`,
                );
                abortController.abort(timeoutError);
                reject(timeoutError);
              }, contract.timeoutMs);
            }),
          );
        }
        const output = await Promise.race(races);
        // NPV2-021 红线：后置条件不成立 → FAILED，任务不得标 SUCCEEDED。
        if (contract.verifier) {
          const ok = await contract.verifier(toolInput, output, this.context);
          if (!ok) {
            await this.finishToolInvocation(
              invocation,
              "FAILED",
              output,
              "POSTCONDITION_FAILED",
            );
            this.audit.push({
              taskId: task.id,
              actionId: action.id,
              tool: action.tool,
              actor: this.options.actor ?? "system",
              at: now(),
              detail: `postcondition failed: ${action.tool}`,
            });
            return {
              actionId: action.id,
              status: "FAILED",
              error: "POSTCONDITION_FAILED",
            };
          }
        }
        await this.finishToolInvocation(
          invocation,
          "EXECUTED",
          output,
          undefined,
        );
        invocation.retries =
          (contract.retries ?? 0) - attemptsLeft > invocation.retries
            ? (contract.retries ?? 0) - attemptsLeft
            : invocation.retries;
        if (invocation.retries > 0 && this.options.stepRepository) {
          await this.options.stepRepository.updateToolInvocation({
            invocationId: invocation.id,
            retries: invocation.retries,
          });
        }
        this.audit.push({
          taskId: task.id,
          actionId: action.id,
          tool: action.tool,
          actor: this.options.actor ?? "system",
          at: now(),
          detail: `executed ${action.tool}`,
        });
        return { actionId: action.id, status: "EXECUTED", output };
      } catch (error) {
        lastError = String(error);
        if (this.lostLeaseTasks.has(task.id)) attemptsLeft = 0;
        // 重试窗口内：记一次重试再进下一轮。
        if (attemptsLeft > 0) {
          invocation.retries += 1;
          continue;
        }
      } finally {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (abortListener) {
          abortController.signal.removeEventListener("abort", abortListener);
        }
        if (this.activeToolControllers.get(task.id) === abortController) {
          this.activeToolControllers.delete(task.id);
        }
      }
    }
    await this.finishToolInvocation(
      invocation,
      "FAILED",
      undefined,
      lastError,
    );
    this.audit.push({
      taskId: task.id,
      actionId: action.id,
      tool: action.tool,
      actor: this.options.actor ?? "system",
      at: now(),
      detail: `tool failed: ${lastError}`,
    });
    return {
      actionId: action.id,
      status: "FAILED",
      error: lastError,
    };
  }
}
