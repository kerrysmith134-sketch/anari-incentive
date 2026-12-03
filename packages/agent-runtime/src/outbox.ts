import type { AgentTask } from "./types.js";
import type { AgentScheduler } from "./scheduler.js";

export interface OutboxEvent {
  id: string;
  tenantId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: string;
  /** Monotonic attempt_count returned by PostgreSQL for this exact claim. */
  claimAttempt?: number;
}

export type OutboxClaimContext = {
  workerId: string;
  /** 租约时长毫秒；崩溃后租约到期，事件可被重新领取（不丢失）。 */
  leaseMs: number;
} & (
  | {
      /** 单租户 worker：只能领取该租户的事件。 */
      tenantId: string;
      tenantIds?: never;
    }
  | {
      /** 多租户 worker：只能领取签名 JWT 明确授权的租户集合。 */
      tenantIds: string[];
      tenantId?: never;
    }
);

export interface OutboxSource {
  /** 旧式非原子拉取（兼容）；实现原子 claim 的源可不暴露。 */
  claimBatch(limit: number): Promise<OutboxEvent[]>;
  /**
   * 发布回执必须绑定原始 claim 范围与 worker 租约，防止旧 worker
   * 在租约过期/被其它 worker 重新领取后仍确认事件。
   */
  markPublished(
    event: Pick<OutboxEvent, "id" | "tenantId" | "claimAttempt">,
    claim?: OutboxClaimContext,
  ): Promise<void>;
  /**
   * NPV2-023：原子领取——FOR UPDATE SKIP LOCKED + 租约；两个 poller
   * 竞争同一事件时恰有一个成功。实现方应同时推进 attempt_count。
   * tenantId/tenantIds 必须显式提供；不得把缺失范围解释为全局队列授权。
   */
  claimBatchAtomic?(input: OutboxClaimContext & {
    limit: number;
  }): Promise<OutboxEvent[]>;
  /** 仅恢复本次 worker 获授权租户的过期租约。 */
  recoverExpiredClaims?(scope: OutboxClaimContext): Promise<number>;
}

/**
 * Polls the transactional outbox and turns domain events into proactive agent
 * work. Events are marked published after dispatch; agent tasks are
 * idempotent, so a crash after dispatch but before markPublished is safe.
 */
export class OutboxPoller {
  constructor(
    private readonly source: OutboxSource,
    private readonly scheduler: AgentScheduler,
    private readonly batchSize = 50,
    /**
     * AUD-013/P0：多租户消费时按事件租户解析 scheduler。缺省时只允许
     * 消费与 scheduler 同租户的事件（否则抛错，绝不跨租户落任务）。
     */
    private readonly options: {
      schedulerFor?: (tenantId: string) => AgentScheduler;
    } = {},
  ) {}

  private schedulerFor(event: TenantScopedEvent): AgentScheduler {
    const resolved = this.options.schedulerFor?.(event.tenantId);
    if (resolved) return resolved;
    if (event.tenantId !== this.scheduler.tenant) {
      throw new Error(
        `OUTBOX_CROSS_TENANT_DISPATCH: event ${event.id} belongs to tenant ` +
          `${event.tenantId} but the poller is bound to ${this.scheduler.tenant}; ` +
          "provide schedulerFor() for multi-tenant consumption",
      );
    }
    return this.scheduler;
  }

  /**
   * NPV2-023：一轮消费。支持原子 claim 的源走租约路径（先恢复过期租约）；
   * 重复投递安全——scheduler.emit 的幂等键含 eventId，同一事件重复处理
   * 不会产生重复任务。
   */
  async pollOnce(
    claim?: OutboxClaimContext,
  ): Promise<AgentTask[]> {
    const tasks: AgentTask[] = [];
    if (claim && this.source.claimBatchAtomic) {
      if (this.source.recoverExpiredClaims) {
        await this.source.recoverExpiredClaims(claim);
      }
      const events = await this.source.claimBatchAtomic({
        ...claim,
        limit: this.batchSize,
      });
      for (const event of events) {
        const produced = await this.schedulerFor(event).emit(
          event.eventType,
          event.payload,
          event.id,
        );
        tasks.push(...produced);
        if (!Number.isSafeInteger(event.claimAttempt) || (event.claimAttempt ?? 0) < 1) {
          throw new Error(`OUTBOX_CLAIM_FENCE_MISSING:${event.id}`);
        }
        await this.source.markPublished(
          event,
          claim,
        );
      }
      return tasks;
    }
    if (this.source.claimBatchAtomic) {
      throw new Error("OUTBOX_CLAIM_CONTEXT_REQUIRED");
    }
    const events = await this.source.claimBatch(this.batchSize);
    for (const event of events) {
      const produced = await this.schedulerFor(event).emit(
        event.eventType,
        event.payload,
        event.id,
      );
      tasks.push(...produced);
      await this.source.markPublished(
        { id: event.id, tenantId: event.tenantId },
        claim,
      );
    }
    return tasks;
  }
}

interface TenantScopedEvent {
  id: string;
  tenantId: string;
}
