/**
 * 通知域路由（NPV2-011）。
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import type { IncentiveStore } from "../../store-interface.js";
import { createNotificationSchema } from "@anari/contracts";
import { data, idOf, ownPersonId, parse, requireRoles } from "../../http-helpers.js";
import { ForbiddenError } from "@anari/auth";

export function registerNotificationRoutes(deps: {
  storeFor: (request: FastifyRequest) => IncentiveStore;
}): FastifyPluginAsync {
  const { storeFor } = deps;
  return async (app: FastifyInstance) => {
    app.post("/api/v1/notifications", async (request, reply) => {
      requireRoles(request, "manager", "integration");
      const body = parse(createNotificationSchema, request.body);
      return reply
        .status(201)
        .send(data(await storeFor(request).createNotification(body), request));
    });

    const notificationViewer = (request: FastifyRequest) => {
      const personId = ownPersonId(request);
      if (!personId) {
        throw new ForbiddenError("employee identity is required to view and mark notifications");
      }
      const roles = request.authContext?.roles ?? [];
      const audiences: string[] = [];
      if (roles.includes("manager")) audiences.push("MANAGER");
      if (roles.includes("finance")) audiences.push("FINANCE");
      if (roles.includes("admin") || roles.includes("platform_admin")) {
        audiences.push("MANAGER", "FINANCE", "ADMIN");
      }
      return { personId, audiences };
    };

    app.get("/api/v1/notifications", async (request) => {
      const query = request.query as { status?: string };
      const viewer = notificationViewer(request);
      return data(
        await storeFor(request).listNotifications({
          viewerPersonId: viewer.personId,
          viewerAudiences: viewer.audiences,
          status: query.status,
        }),
        request,
      );
    });

    app.post("/api/v1/notifications/read-all", async (request) => {
      const viewer = notificationViewer(request);
      const notifications = await storeFor(request).listNotifications({
        viewerPersonId: viewer.personId,
        viewerAudiences: viewer.audiences,
      });
      let marked = 0;
      for (const notification of notifications) {
        if (notification.status === "UNREAD") {
          await storeFor(request).markNotificationRead(
            notification.id,
            viewer.personId,
            viewer.audiences,
          );
          marked += 1;
        }
      }
      return data({ marked }, request);
    });

    app.post("/api/v1/notifications/:id/read", async (request) => {
      const viewer = notificationViewer(request);
      const visible = await storeFor(request).listNotifications({
        viewerPersonId: viewer.personId,
        viewerAudiences: viewer.audiences,
      });
      if (!visible.some((notification) => notification.id === idOf(request))) {
        throw new ForbiddenError("notification is not visible to this person");
      }
      return data(
        await storeFor(request).markNotificationRead(
          idOf(request),
          viewer.personId,
          viewer.audiences,
        ),
        request,
      );
    });

  };
}
