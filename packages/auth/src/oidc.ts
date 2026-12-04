import {
  SignJWT,
  createRemoteJWKSet,
  jwtVerify,
  type JWTVerifyGetKey,
  type KeyLike,
} from "jose";
import { AuthError, type AuthContext, type AuthInput, type Authenticator } from "./types.js";

export interface OidcOptions {
  issuer: string;
  audience: string;
  jwksUrl?: string;
  /** Injectable for tests or local JWKS. */
  keyResolver?: JWTVerifyGetKey;
  tenantClaim?: string;
  personClaim?: string;
  /**
   * 允许作为服务主体的 OAuth client id（azp 声明）。只有这些客户端在
   * 无 person 声明时才可代办 body actor；其它无 person 令牌一律 fail-closed。
   */
  servicePrincipalClientIds?: string[];
  /** Signed JWT array claim listing additional tenants a service principal may access. Defaults to tenant_ids. */
  tenantScopeClaim?: string;
}

/**
 * OIDC/JWT authenticator. The token must carry a tenant claim (default
 * `tenant_id`), a subject and optional roles. Tenant isolation still has to be
 * enforced by the store/persistence layer; this class only establishes identity.
 */
export class OidcJwtAuthenticator implements Authenticator {
  private readonly keyResolver: JWTVerifyGetKey;

  constructor(private readonly options: OidcOptions) {
    if (!options.keyResolver && !options.jwksUrl) {
      throw new Error("OidcJwtAuthenticator requires jwksUrl or keyResolver");
    }
    this.keyResolver =
      options.keyResolver ?? createRemoteJWKSet(new URL(options.jwksUrl!));
  }

  async authenticate(input: AuthInput): Promise<AuthContext> {
    if (!input.authorization?.startsWith("Bearer ")) {
      throw new AuthError("UNAUTHENTICATED", "Bearer token required");
    }
    const token = input.authorization.slice("Bearer ".length);
    try {
      const { payload } = await jwtVerify(token, this.keyResolver, {
        issuer: this.options.issuer,
        audience: this.options.audience,
      });
      const tenantId = payload[this.options.tenantClaim ?? "tenant_id"];
      if (
        typeof tenantId !== "string" ||
        tenantId.trim().length === 0 ||
        tenantId.trim() !== tenantId
      ) {
        throw new AuthError(
          "TENANT_CLAIM_MISSING",
          "token must carry a canonical non-empty tenant claim",
        );
      }
      if (typeof payload.sub !== "string" || payload.sub.trim().length === 0) {
        throw new AuthError("SUBJECT_CLAIM_MISSING", "token has no valid subject claim");
      }
      const rawRoles = payload.roles;
      const roles = Array.isArray(rawRoles)
        ? rawRoles.filter((role): role is string => typeof role === "string")
        : typeof rawRoles === "string"
          ? [rawRoles]
          : [];
      const rawPersonId = payload[this.options.personClaim ?? "person_id"];
      if (
        rawPersonId !== undefined &&
        rawPersonId !== null &&
        (typeof rawPersonId !== "string" ||
          rawPersonId.length === 0 ||
          rawPersonId.trim().length === 0)
      ) {
        throw new AuthError(
          "PERSON_CLAIM_INVALID",
          "person identity claim must be a non-empty, non-blank string or absent",
        );
      }
      const personId = typeof rawPersonId === "string" ? rawPersonId : undefined;
      const azp = typeof payload.azp === "string" ? payload.azp : undefined;
      const allowed = this.options.servicePrincipalClientIds ?? [];
      // Only an absent/null person claim can be a machine identity. Empty
      // strings are malformed, not an alternate spelling of "no person".
      const servicePrincipal =
        personId === undefined &&
        azp !== undefined &&
        allowed.includes(azp);
      let allowedTenantIds: string[] | undefined;
      const rawTenantScope = payload[this.options.tenantScopeClaim ?? "tenant_ids"];
      // The cross-tenant scope is meaningful only for an allowlisted machine
      // identity. Human tokens and unapproved clients never inherit this claim.
      if (servicePrincipal && rawTenantScope !== undefined) {
        if (
          !Array.isArray(rawTenantScope) ||
          rawTenantScope.length > 500 ||
          rawTenantScope.some(
            (value) => typeof value !== "string" || value.trim().length === 0,
          )
        ) {
          throw new AuthError(
            "TENANT_SCOPE_INVALID",
            "service principal tenant scope must be an array of non-empty tenant IDs",
          );
        }
        allowedTenantIds = [
          ...new Set(
            rawTenantScope
              .map((value) => (value as string).trim())
              .filter((value) => value !== tenantId),
          ),
        ];
      }
      return {
        tenantId,
        userId: payload.sub,
        roles,
        ...(typeof personId === "string" && personId.length > 0
          ? { personId }
          : {}),
        ...(servicePrincipal ? { servicePrincipal: true, servicePrincipalClientId: azp! } : {}),
        ...(allowedTenantIds ? { allowedTenantIds } : {}),
      };
    } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new AuthError("INVALID_TOKEN", "token verification failed");
    }
  }
}

/** Test helper: sign a token with a local key. */
export async function signTestToken(
  privateKey: KeyLike,
  claims: Record<string, unknown>,
  options: { issuer: string; audience: string },
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(options.issuer)
    .setAudience(options.audience)
    .setSubject(String(claims.sub ?? "test-user"))
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
}
