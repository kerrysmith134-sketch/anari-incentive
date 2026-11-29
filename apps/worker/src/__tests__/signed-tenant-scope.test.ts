import { describe, expect, it, vi } from "vitest";
import type { AuthContext, Authenticator, TokenProvider } from "@anari/auth";
import { createSignedTenantIdsProvider } from "../signed-tenant-scope.js";

function authContext(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    tenantId: "tenant-primary",
    userId: "client-credentials-worker",
    roles: ["integration"],
    servicePrincipal: true,
    allowedTenantIds: ["tenant-b", "tenant-c"],
    ...overrides,
  };
}

describe("signed worker tenant scope", () => {
  it("uses only the verified primary tenant and signed additional tenant IDs", async () => {
    const tokenProvider = {
      getToken: vi.fn(async () => "signed-token-1"),
    } as TokenProvider;
    const authenticator = {
      authenticate: vi.fn(async () => authContext({
        allowedTenantIds: ["tenant-b", "tenant-primary", "tenant-c", "tenant-b"],
      })),
    } as unknown as Authenticator;

    const listTenantIds = createSignedTenantIdsProvider(
      tokenProvider,
      authenticator,
      "tenant-primary",
    );

    await expect(listTenantIds()).resolves.toEqual([
      "tenant-primary",
      "tenant-b",
      "tenant-c",
    ]);
    expect(authenticator.authenticate).toHaveBeenCalledWith({
      authorization: "Bearer signed-token-1",
    });
  });

  it("reuses the verified scope only while the bearer token is unchanged", async () => {
    let token = "token-1";
    const tokenProvider = {
      getToken: vi.fn(async () => token),
    } as TokenProvider;
    const authenticate = vi.fn(async ({ authorization }: { authorization?: string }) => {
      const primary = authorization === "Bearer token-1" ? "tenant-a" : "tenant-b";
      return authContext({ tenantId: primary, allowedTenantIds: [] });
    });
    const authenticator = { authenticate } as unknown as Authenticator;
    const listTenantIds = createSignedTenantIdsProvider(
      tokenProvider,
      authenticator,
      "tenant-a",
    );

    await expect(listTenantIds()).resolves.toEqual(["tenant-a"]);
    await expect(listTenantIds()).resolves.toEqual(["tenant-a"]);
    expect(authenticate).toHaveBeenCalledTimes(1);

    token = "token-2";
    await expect(listTenantIds()).rejects.toThrow(
      "WORKER_PRIMARY_TENANT_OUTSIDE_SIGNED_SCOPE",
    );
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the bearer token is not an allowlisted service principal", async () => {
    const tokenProvider = {
      getToken: vi.fn(async () => "human-token"),
    } as TokenProvider;
    const authenticator = {
      authenticate: vi.fn(async () => authContext({
        servicePrincipal: false,
        allowedTenantIds: ["tenant-b"],
      })),
    } as unknown as Authenticator;
    const listTenantIds = createSignedTenantIdsProvider(
      tokenProvider,
      authenticator,
      "tenant-primary",
    );

    await expect(listTenantIds()).rejects.toThrow(
      "WORKER_TENANT_SCOPE_REQUIRES_ALLOWLISTED_SERVICE_PRINCIPAL",
    );
  });

  it("fails closed when the configured primary tenant is outside signed scope", async () => {
    const tokenProvider = {
      getToken: vi.fn(async () => "scoped-token"),
    } as TokenProvider;
    const authenticator = {
      authenticate: vi.fn(async () => authContext({
        tenantId: "tenant-a",
        allowedTenantIds: ["tenant-b"],
      })),
    } as unknown as Authenticator;
    const listTenantIds = createSignedTenantIdsProvider(
      tokenProvider,
      authenticator,
      "tenant-c",
    );

    await expect(listTenantIds()).rejects.toThrow(
      "WORKER_PRIMARY_TENANT_OUTSIDE_SIGNED_SCOPE",
    );
  });
});
