import { describe, expect, it } from "vitest";
import type { FastifyRequest } from "fastify";
import { ForbiddenError, type AuthContext } from "@anari/auth";
import { tenantOf } from "../http-helpers.js";

function requestFor(
  authContext: AuthContext,
  tenantHeader?: string | string[],
): FastifyRequest {
  return {
    authContext,
    headers: { "x-tenant-id": tenantHeader },
  } as unknown as FastifyRequest;
}

describe("authenticated tenant scope", () => {
  it("uses the signed primary tenant when no tenant header is supplied", () => {
    expect(
      tenantOf(requestFor({
        tenantId: "tenant-a",
        userId: "human-1",
        roles: ["manager"],
        personId: "person-1",
      })),
    ).toBe("tenant-a");
  });

  it("allows a request header equal to the authenticated tenant", () => {
    expect(
      tenantOf(requestFor({
        tenantId: "tenant-a",
        userId: "human-1",
        roles: ["manager"],
        personId: "person-1",
      }, "tenant-a")),
    ).toBe("tenant-a");
  });

  it("allows an allowlisted service principal to select a signed tenant", () => {
    expect(
      tenantOf(requestFor({
        tenantId: "tenant-a",
        userId: "worker-1",
        roles: ["integration"],
        servicePrincipal: true,
        allowedTenantIds: ["tenant-b", "tenant-c"],
      }, "tenant-b")),
    ).toBe("tenant-b");
  });

  it("accepts the already-selected tenant on subsequent tenant lookups", () => {
    expect(
      tenantOf(requestFor({
        tenantId: "tenant-b",
        authenticatedTenantId: "tenant-a",
        userId: "worker-1",
        roles: ["integration"],
        servicePrincipal: true,
        allowedTenantIds: ["tenant-b"],
      }, "tenant-b")),
    ).toBe("tenant-b");
  });

  it("rejects tenant switching for a human even if a scope field is present", () => {
    expect(() => tenantOf(requestFor({
      tenantId: "tenant-a",
      userId: "human-1",
      roles: ["manager"],
      personId: "person-1",
      allowedTenantIds: ["tenant-b"],
    }, "tenant-b"))).toThrow(ForbiddenError);
  });

  it("rejects tenant switching for a service principal without explicit scope", () => {
    expect(() => tenantOf(requestFor({
      tenantId: "tenant-a",
      userId: "worker-1",
      roles: ["integration"],
      servicePrincipal: true,
    }, "tenant-b"))).toThrow(ForbiddenError);
  });

  it("rejects malformed or blank tenant headers", () => {
    const context = {
      tenantId: "tenant-a",
      userId: "worker-1",
      roles: ["integration"],
      servicePrincipal: true,
      allowedTenantIds: ["tenant-b"],
    } satisfies AuthContext;
    expect(() => tenantOf(requestFor(context, ""))).toThrow(ForbiddenError);
    expect(() => tenantOf(requestFor(context, ["tenant-b"]))).toThrow(ForbiddenError);
  });
});
