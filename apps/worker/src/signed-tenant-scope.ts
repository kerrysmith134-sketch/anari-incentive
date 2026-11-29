import type { Authenticator, TokenProvider } from "@anari/auth";

/**
 * Resolve the worker's tenant allowlist from the exact bearer token it sends
 * to the API. The supplied authenticator must verify signature, issuer,
 * audience, service-principal client allowlist, and the signed tenant_ids claim.
 *
 * The verified scope is cached only while the token string is unchanged. When
 * the token provider rotates the token, the new token is verified before any
 * new tenant is scheduled or claimed.
 */
export function createSignedTenantIdsProvider(
  tokenProvider: TokenProvider,
  authenticator: Authenticator,
  requiredPrimaryTenantId: string,
): () => Promise<string[]> {
  let cachedToken: string | undefined;
  let cachedTenantIds: string[] | undefined;

  return async () => {
    const token = await tokenProvider.getToken();
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("WORKER_TENANT_SCOPE_TOKEN_MISSING");
    }

    if (token !== cachedToken || !cachedTenantIds) {
      const context = await authenticator.authenticate({
        authorization: `Bearer ${token}`,
      });
      if (context.servicePrincipal !== true) {
        throw new Error("WORKER_TENANT_SCOPE_REQUIRES_ALLOWLISTED_SERVICE_PRINCIPAL");
      }
      const tenantIds = [
        ...new Set(
          [context.tenantId, ...(context.allowedTenantIds ?? [])]
            .filter((value): value is string =>
              typeof value === "string" && value.trim().length > 0,
            )
            .map((value) => value.trim()),
        ),
      ];
      if (tenantIds.length === 0) {
        throw new Error("WORKER_TENANT_SCOPE_EMPTY");
      }
      if (!tenantIds.includes(requiredPrimaryTenantId)) {
        throw new Error("WORKER_PRIMARY_TENANT_OUTSIDE_SIGNED_SCOPE");
      }
      cachedToken = token;
      cachedTenantIds = tenantIds;
    }

    return [...cachedTenantIds];
  };
}
