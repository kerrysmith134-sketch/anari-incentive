/**
 * Notification：站内通知
 *
 * 行为保持型重构：以下方法体从原 `apps/api/src/pg-store.ts` 逐字搬移，
 * 本层通过继承叠加到 `PgStore` 上；方法名、签名、SQL、事务边界、错误映射与审计顺序均未变。
 */

import { randomUUID } from "node:crypto";
import { type QueryResultRow } from "pg";
import { type InAppNotification } from "@anari/domain";
import { resolveCycleReadinessNotificationKey } from "../notification-idempotency.js";
import { PgStoreMeasurement } from "./measurement.js";
import { iso, notFound } from "../pg-store-support.js";

export class PgStoreNotifications extends PgStoreMeasurement {
  async createNotification(input: {
    recipientPersonId?: string;
    audience: "PERSON" | "MANAGER" | "FINANCE" | "ADMIN";
    title: string;
    body: string;
    sourceType?: string;
    sourceId?: string;
    idempotencyKey?: string;
  }): Promise<InAppNotification> {
    return this.tx(async (client) => {
      let idempotencyKey = input.idempotencyKey;
      if (
        input.sourceType === "EVALUATION_CYCLE" &&
        input.audience === "MANAGER" &&
        input.sourceId &&
        idempotencyKey?.startsWith(`cycle-readiness:${input.sourceId}:`)
      ) {
        // The lock makes state transition detection + notification insertion
        // atomic across multiple Worker replicas for the same tenant/cycle.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          `${this.tenantId}:cycle-readiness:${input.sourceId}`,
        ]);
        const prior = await client.query(
          `SELECT * FROM notifications
            WHERE tenant_id=$1
              AND source_type='EVALUATION_CYCLE'
              AND source_id=$2
              AND audience='MANAGER'
              AND recipient_person_id IS NULL
              AND idempotency_key LIKE $3
            ORDER BY created_at DESC, id DESC`,
          [
            this.tenantId,
            input.sourceId,
            `cycle-readiness:${input.sourceId}:%`,
          ],
        );
        const resolution = resolveCycleReadinessNotificationKey({
          sourceType: input.sourceType,
          audience: input.audience,
          sourceId: input.sourceId,
          idempotencyKey,
          existingKeys: prior.rows.flatMap((row) =>
            row.idempotency_key ? [String(row.idempotency_key)] : [],
          ),
        });
        if (resolution.kind === "UNCHANGED") {
          const existing = prior.rows.find(
            (row) => row.idempotency_key === resolution.idempotencyKey,
          );
          if (existing) return this.mapNotification(existing);
        }
        if (resolution.kind === "TRANSITION") {
          idempotencyKey = resolution.idempotencyKey;
        }
      }

      if (idempotencyKey) {
        const existing = await client.query(
          `SELECT * FROM notifications
            WHERE tenant_id = $1 AND idempotency_key = $2
            LIMIT 1`,
          [this.tenantId, idempotencyKey],
        );
        if (existing.rows[0]) return this.mapNotification(existing.rows[0]);
      }
      const { rows } = await client.query(
        `INSERT INTO notifications
          (id, tenant_id, recipient_person_id, audience, title, body,
           source_type, source_id, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          randomUUID(),
          this.tenantId,
          input.recipientPersonId ?? null,
          input.audience,
          input.title,
          input.body,
          input.sourceType ?? null,
          input.sourceId ?? null,
          idempotencyKey ?? null,
        ],
      );
      if (rows[0]) return this.mapNotification(rows[0]);
      // 并发窗口：唯一索引挡下重复插入——回查既有通知。
      const raced = await client.query(
        `SELECT * FROM notifications
          WHERE tenant_id = $1 AND idempotency_key = $2
          LIMIT 1`,
        [this.tenantId, idempotencyKey],
      );
      return this.mapNotification(raced.rows[0]);
    });
  }

  async listNotifications(filter?: {
    recipientPersonId?: string;
    audience?: string;
    status?: string;
    viewerPersonId?: string;
    viewerAudiences?: string[];
  }): Promise<InAppNotification[]> {
    return this.tx(async (client) => {
      if (filter?.viewerPersonId) {
        const values: unknown[] = [
          this.tenantId,
          filter.viewerPersonId,
          filter.viewerAudiences ?? [],
        ];
        const conditions = [
          `(n.recipient_person_id=$2 OR (n.recipient_person_id IS NULL AND n.audience=ANY($3::text[])))`,
        ];
        if (filter.status) {
          values.push(filter.status);
          conditions.push(
            `(CASE WHEN n.recipient_person_id IS NULL THEN
              CASE WHEN nr.read_at IS NULL THEN 'UNREAD' ELSE 'READ' END
              ELSE n.status END)=$${values.length}`,
          );
        }
        const { rows } = await client.query(
          `SELECT n.*, nr.read_at AS viewer_read_at
             FROM notifications n
             LEFT JOIN notification_reads nr
               ON nr.tenant_id=n.tenant_id
              AND nr.notification_id=n.id
              AND nr.person_id=$2
            WHERE n.tenant_id=$1 AND ${conditions.join(" AND ")}
            ORDER BY n.created_at DESC`,
          values,
        );
        return rows.map((row) => this.mapNotification(row, filter.viewerPersonId));
      }
      const conditions = ["tenant_id=$1"];
      const values: unknown[] = [this.tenantId];
      if (filter?.recipientPersonId) {
        values.push(filter.recipientPersonId);
        conditions.push(`recipient_person_id=$${values.length}`);
      }
      if (filter?.audience) {
        values.push(filter.audience);
        conditions.push(`audience=$${values.length}`);
      }
      if (filter?.status) {
        values.push(filter.status);
        conditions.push(`status=$${values.length}`);
      }
      const { rows } = await client.query(
        `SELECT * FROM notifications WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`,
        values,
      );
      return rows.map((row) => this.mapNotification(row));
    });
  }

  async markNotificationRead(
    id: string,
    viewerPersonId?: string,
    viewerAudiences: string[] = [],
  ): Promise<InAppNotification> {
    return this.tx(async (client) => {
      if (viewerPersonId) {
        const selected = await client.query(
          `SELECT * FROM notifications
            WHERE tenant_id=$1 AND id=$2
              AND (recipient_person_id=$3 OR
                (recipient_person_id IS NULL AND audience=ANY($4::text[])))
            LIMIT 1`,
          [this.tenantId, id, viewerPersonId, viewerAudiences],
        );
        const notification = selected.rows[0];
        if (!notification) notFound("Notification", id);

        if (notification.recipient_person_id === null) {
          await client.query(
            `INSERT INTO notification_reads (tenant_id, notification_id, person_id)
             VALUES ($1,$2,$3)
             ON CONFLICT (tenant_id, notification_id, person_id) DO NOTHING`,
            [this.tenantId, id, viewerPersonId],
          );
          const receipt = await client.query(
            `SELECT read_at FROM notification_reads
              WHERE tenant_id=$1 AND notification_id=$2 AND person_id=$3`,
            [this.tenantId, id, viewerPersonId],
          );
          return this.mapNotification(
            { ...notification, viewer_read_at: receipt.rows[0]?.read_at },
            viewerPersonId,
          );
        }

        const { rows } = await client.query(
          `UPDATE notifications SET status='READ', read_at=COALESCE(read_at, now())
            WHERE tenant_id=$1 AND id=$2 AND recipient_person_id=$3 RETURNING *`,
          [this.tenantId, id, viewerPersonId],
        );
        if (!rows[0]) notFound("Notification", id);
        return this.mapNotification(rows[0]);
      }

      // Backwards-compatible direct store calls may mark only a personal notice.
      // Broadcast reads always require an authenticated viewer.
      const { rows } = await client.query(
        `UPDATE notifications SET status='READ', read_at=COALESCE(read_at, now())
          WHERE tenant_id=$1 AND id=$2 AND recipient_person_id IS NOT NULL RETURNING *`,
        [this.tenantId, id],
      );
      if (!rows[0]) notFound("Notification", id);
      return this.mapNotification(rows[0]);
    });
  }

  private mapNotification(
    row: QueryResultRow,
    viewerPersonId?: string,
  ): InAppNotification {
    const broadcast = Boolean(viewerPersonId) && row.recipient_person_id == null;
    const readAt = broadcast ? row.viewer_read_at : row.read_at;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      recipientPersonId: row.recipient_person_id ?? undefined,
      audience: row.audience,
      title: row.title,
      body: row.body,
      sourceType: row.source_type ?? undefined,
      sourceId: row.source_id ?? undefined,
      idempotencyKey: row.idempotency_key ?? undefined,
      status: broadcast ? (readAt ? "READ" : "UNREAD") : row.status,
      createdAt: iso(row.created_at) ?? new Date().toISOString(),
      readAt: iso(readAt),
    };
  }
}
