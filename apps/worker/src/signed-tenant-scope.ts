import type { Authenticator, TokenProvider } from "@anari/auth";

/**
 * Resolve the worker's tenant allowlist from the exact bearer token it sends
 * to the API. The supplied authenticator must verify signature, issuer,
 * audience, service-principal client allowlist, and the signed tenant_ids claim.
 *
 * The exact bearer token is re-verified on every scope resolution. This
 * intentionally re-checks exp/nbf even when a token provider accidentally
 * returns the same token string after expiry; JWKS keys remain cached by jose.
 */
export function createSignedTenantIdsProvider(
  tokenProvider: TokenProvider,
  authenticator: Authenticator,
  requiredPrimaryTenantId: string,
): () => Promise<string[]> {
  return async () => {
    const token = await tokenProvider.getToken();
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("WORKER_TENANT_SCOPE_TOKEN_MISSING");
    }

    {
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
      return tenantIds;
    }
  };
}
