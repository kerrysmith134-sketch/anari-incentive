import type { Pool, PoolClient } from "pg";
import type { OutboxClaimContext, OutboxEvent, OutboxSource } from "@anari/agent-runtime";

export class PgOutboxSource implements OutboxSource {
  constructor(
    private readonly pool: Pool,
    private readonly tenantId: string,
  ) {}

  private async withTenant<T>(
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        this.tenantId,
      ]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** 旧式非原子拉取（兼容单租户语义）。 */
  async claimBatch(limit: number): Promise<OutboxEvent[]> {
    return this.withTenant(async (client) => {
      const { rows } = await client.query(
        `SELECT id, tenant_id, event_type, payload, occurred_at
           FROM outbox_events
          WHERE tenant_id = $1 AND published_at IS NULL
          ORDER BY occurred_at, id
          LIMIT $2`,
        [this.tenantId, limit],
      );
      return rows.map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        eventType: row.event_type,
        payload: row.payload ?? {},
        occurredAt: new Date(row.occurred_at).toISOString(),
      }));
    });
  }

  /**
   * NPV2-002：平台事务本地提升——outbox_events 有 FORCE RLS 且策略含
   * platform_admin 旁路；本 worker 的跨租户读写仍必须附带已验签的租户白名单。
   */
  private async platformTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.platform_admin', 'on', true)",
      );
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await this.rollbackQuiet(client);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * NPV2-023：原子领取——在显式租户范围内 FOR UPDATE SKIP LOCKED；
   * 租约到期前其他 poller 不会重复消费；attempt_count 同步推进。
   */
  async claimBatchAtomic(
    input: OutboxClaimContext & { limit: number },
  ): Promise<OutboxEvent[]> {
    const scope = this.tenantScopePredicate(input, 2);
    if (scope.empty) return [];
    return this.platformTx(async (client) => {
      const { rows } = await client.query(
        `SELECT id, tenant_id, event_type, payload, occurred_at
           FROM outbox_events
          WHERE published_at IS NULL
            AND (claimed_until IS NULL OR claimed_until < now())
            AND ${scope.sql}
          ORDER BY occurred_at, id
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [input.limit, scope.value],
      );
      const claimed: OutboxEvent[] = [];
      for (const row of rows) {
        const updated = await client.query(
          `UPDATE outbox_events
              SET claimed_by = $2,
                  claimed_until = now() + ($3::bigint * interval '1 millisecond'),
                  attempt_count = attempt_count + 1
            WHERE id = $1 AND tenant_id = $4
            RETURNING attempt_count`,
          [
            row.id,
            input.workerId,
            input.leaseMs,
            row.tenant_id,
          ],
        );
        if (
          updated.rowCount !== 1 ||
          !Number.isSafeInteger(updated.rows[0]?.attempt_count) ||
          updated.rows[0].attempt_count < 1
        ) {
          throw new Error(
            `OUTBOX_CLAIM_FENCE_MISSING:${row.id}:${row.tenant_id}`,
          );
        }
        claimed.push({
          id: row.id,
          tenantId: row.tenant_id,
          eventType: row.event_type,
          payload: row.payload ?? {},
          occurredAt: new Date(row.occurred_at).toISOString(),
          claimAttempt: Number(updated.rows[0].attempt_count),
        });
      }
      return claimed;
    });
  }

  /** 崩溃恢复：只复位本次 worker 获授权租户的过期租约。 */
  async recoverExpiredClaims(scopeInput: OutboxClaimContext): Promise<number> {
    const scope = this.tenantScopePredicate(scopeInput, 1);
    if (scope.empty) return 0;
    return this.platformTx(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE outbox_events
            SET claimed_by = NULL, claimed_until = NULL
          WHERE published_at IS NULL
            AND claimed_until IS NOT NULL AND claimed_until < now()
            AND ${scope.sql}`,
        [scope.value],
      );
      return rowCount ?? 0;
    });
  }

  /**
   * Build a mandatory tenant predicate for platformTx operations. platformTx
   * intentionally bypasses RLS, so every read/write must carry an explicit
   * signed tenant scope; an empty multi-tenant scope produces no work.
   */
  private tenantScopePredicate(
    scope: OutboxClaimContext,
    parameterIndex: number,
  ): { sql: string; value: string | string[]; empty: boolean } {
    if ("tenantId" in scope && typeof scope.tenantId === "string") {
      return {
        sql: "tenant_id = $" + parameterIndex + "::uuid",
        value: scope.tenantId,
        empty: false,
      };
    }
    const tenantIds = "tenantIds" in scope ? scope.tenantIds : undefined;
    const normalizedTenantIds = [
      ...new Set(
        (tenantIds ?? [])
          .filter((tenant) => typeof tenant === "string")
          .map((tenant) => tenant.trim())
          .filter(Boolean),
      ),
    ];
    if (normalizedTenantIds.length === 0) {
      return { sql: "FALSE", value: [], empty: true };
    }
    return {
      sql: "tenant_id = ANY($" + parameterIndex + "::uuid[])",
      value: normalizedTenantIds,
      empty: false,
    };
  }

  private async rollbackQuiet(client: PoolClient): Promise<void> {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
  }
  /**
   * Acknowledge only the event still leased to this worker. The signed scope
   * is checked before opening the privileged platform transaction; the SQL
   * then fences on id + tenant + worker + live lease + unpublished state.
   */
  async markPublished(
    event: Pick<OutboxEvent, "id" | "tenantId"> & { claimAttempt?: number },
    claim?: OutboxClaimContext,
  ): Promise<void> {
    if (!claim) {
      throw new Error("OUTBOX_PUBLISH_SCOPE_REQUIRED");
    }
    const allowed = "tenantId" in claim
      ? claim.tenantId === event.tenantId
      : (claim.tenantIds ?? []).includes(event.tenantId);
    if (!allowed) {
      throw new Error(
        `OUTBOX_PUBLISH_TENANT_SCOPE_MISMATCH:${event.id}:${event.tenantId}`,
      );
    }
    if (!claim.workerId.trim() || !Number.isSafeInteger(claim.leaseMs) || claim.leaseMs <= 0) {
      throw new Error("OUTBOX_PUBLISH_CLAIM_INVALID");
    }
    if (!Number.isSafeInteger(event.claimAttempt) || (event.claimAttempt ?? 0) < 1) {
      throw new Error("OUTBOX_PUBLISH_FENCE_REQUIRED");
    }

    return this.platformTx(async (client) => {
      const result = await client.query(
        `UPDATE outbox_events
            SET published_at = now()
          WHERE id = $1
            AND tenant_id = $2
            AND claimed_by = $3
            AND claimed_until > now()
            AND attempt_count = $4
            AND published_at IS NULL`,
        [event.id, event.tenantId, claim.workerId, event.claimAttempt],
      );
      if (result.rowCount !== 1) {
        throw new Error(
          `OUTBOX_PUBLISH_LEASE_FENCE_MISMATCH:${event.id}:${event.tenantId}:${claim.workerId}:${event.claimAttempt}`,
        );
      }
    });
  }
}
