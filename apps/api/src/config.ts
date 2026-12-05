/**
 * Startup configuration validation.
 *
 * The API and the worker call `assertRuntimeConfig(process.env)` before they
 * bind a port, so an unsafe deployment fails fast at boot instead of silently
 * running with development authentication or a non-durable store.
 *
 * All rules are pure functions of the environment so they can be unit tested.
 */

import { isAbsolute } from "node:path";
import { MIN_INTEGRATION_KEY_LENGTH } from "./integration-crypto.js";

export interface RuntimeConfigIssues {
  /** Problems that must abort startup. */
  fatal: string[];
  /** Problems that should be surfaced but do not block startup. */
  warnings: string[];
}

const truthy = (value: string | undefined): boolean =>
  value === "1" || value?.toLowerCase() === "true";

const hasText = (value: string | undefined): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * Exact sourceSystem -> OIDC azp binding for machine-originated equity payment facts.
 * Every bound client must also be in SERVICE_PRINCIPAL_CLIENT_IDS.
 */
export function resolveEquityPaymentSourceClientIds(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string[]> {
  const raw = env.EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON;
  if (!hasText(raw)) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON must be a JSON object");
  }

  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error("EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON must bind at least one sourceSystem");
  }
  const globallyAllowed = new Set(
    (env.SERVICE_PRINCIPAL_CLIENT_IDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const bindings: Record<string, string[]> = {};
  for (const [sourceSystem, rawIds] of entries) {
    if (!/^[A-Z][A-Z0-9_.-]{0,63}$/.test(sourceSystem)) {
      throw new Error(`invalid equity payment sourceSystem key: ${sourceSystem}`);
    }
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      throw new Error(`equity payment source ${sourceSystem} must have at least one client ID`);
    }
    const ids: string[] = [];
    for (const rawId of rawIds) {
      if (typeof rawId !== "string" || !rawId || rawId.trim() !== rawId) {
        throw new Error(`equity payment source ${sourceSystem} contains an invalid client ID`);
      }
      if (ids.includes(rawId)) {
        throw new Error(`equity payment source ${sourceSystem} contains duplicate client ID ${rawId}`);
      }
      if (!globallyAllowed.has(rawId)) {
        throw new Error(`equity payment client ID ${rawId} is not in SERVICE_PRINCIPAL_CLIENT_IDS`);
      }
      ids.push(rawId);
    }
    bindings[sourceSystem] = ids;
  }
  return bindings;
}

export function validateRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeConfigIssues {
  const fatal: string[] = [];
  const warnings: string[] = [];
  const production = env.NODE_ENV === "production";
  const authMode = env.AUTH_MODE ?? "dev";
  const usePostgres =
    env.STORE === "postgres" ||
    (env.STORE !== "memory" && Boolean(env.DATABASE_URL));

  if (authMode !== "dev" && authMode !== "oidc") {
    fatal.push(
      `AUTH_MODE must be "dev" or "oidc" (got ${JSON.stringify(authMode)})`,
    );
  }

  if (authMode === "oidc") {
    if (!env.OIDC_ISSUER) {
      fatal.push("AUTH_MODE=oidc requires OIDC_ISSUER");
    }
    if (!env.OIDC_AUDIENCE) {
      fatal.push("AUTH_MODE=oidc requires OIDC_AUDIENCE");
    }
    if (!env.OIDC_JWKS_URL) {
      fatal.push("AUTH_MODE=oidc requires OIDC_JWKS_URL");
    }
  }

  if (production) {
    if (authMode === "dev" && !truthy(env.ALLOW_UNSAFE_DEV_AUTH)) {
      fatal.push(
        "AUTH_MODE=dev accepts spoofable X-Tenant-Id/X-User-Id headers; " +
          "set AUTH_MODE=oidc (or ALLOW_UNSAFE_DEV_AUTH=true to accept the risk explicitly)",
      );
    }
    if (!usePostgres && !truthy(env.ALLOW_MEMORY_STORE)) {
      fatal.push(
        "in-memory store loses all data on restart; set STORE=postgres with DATABASE_URL " +
          "(or ALLOW_MEMORY_STORE=true to accept the risk explicitly)",
      );
    }
    if (!env.RATE_LIMIT_PER_MINUTE && !truthy(env.ALLOW_NO_RATE_LIMIT)) {
      warnings.push(
        "RATE_LIMIT_PER_MINUTE is unset; multi-replica deployments must enforce a shared limit at the gateway",
      );
    }
  }

  if (usePostgres && !env.DATABASE_URL) {
    fatal.push("STORE=postgres requires DATABASE_URL");
  }
  if (hasText(env.EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON)) {
    try {
      resolveEquityPaymentSourceClientIds(env);
    } catch (error) {
      fatal.push(error instanceof Error ? error.message : "invalid equity payment source bindings");
    }
  } else if (production) {
    warnings.push(
      "EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON is unset; linked equity payment facts remain fail-closed",
    );
  }
  if (production) {
    if (!hasText(env.EQUITY_ARTIFACTS_ROOT)) fatal.push("EQUITY_ARTIFACTS_ROOT is required in production for controlled share-register artifact verification");
    else if (!isAbsolute(env.EQUITY_ARTIFACTS_ROOT)) fatal.push("EQUITY_ARTIFACTS_ROOT must be an absolute path to the read-only Vault artifact mount");
    if (!hasText(env.EQUITY_ARTIFACT_ATTESTATION_KEY) || !/^[a-f0-9]{64}$/i.test(env.EQUITY_ARTIFACT_ATTESTATION_KEY)) fatal.push("EQUITY_ARTIFACT_ATTESTATION_KEY must be a 32-byte high-entropy key encoded as 64 hexadecimal characters");
  }
  if (env.MAX_EQUITY_ARTIFACT_BYTES !== undefined) {
    const n = Number(env.MAX_EQUITY_ARTIFACT_BYTES);
    if (!Number.isSafeInteger(n) || n < 1 || n > 100 * 1024 * 1024) fatal.push("MAX_EQUITY_ARTIFACT_BYTES must be an integer between 1 and 104857600");
  }

  // NP-009 / 2026-11-21 audit: webhook signatures and raw-payload encryption
  // must never fall back to SESSION_SECRET or a public development default in
  // production, and the two keys must not be the same value.
  const signingSecret = env.WEBHOOK_SIGNING_SECRET;
  const rawPayloadKey = env.WEBHOOK_RAW_KEY;
  // KMS/Vault sidecars may project a keyring file instead of env vars.
  const keyringFile = hasText(env.WEBHOOK_KEYRING_FILE);
  const hasSigningSecret = hasText(signingSecret) || keyringFile;
  const hasRawPayloadKey = hasText(rawPayloadKey) || keyringFile;

  if (production) {
    if (!hasSigningSecret) {
      fatal.push(
        "WEBHOOK_SIGNING_SECRET is required in production; set a dedicated " +
          `secret of at least ${MIN_INTEGRATION_KEY_LENGTH} characters ` +
          "(never reuse SESSION_SECRET)",
      );
    } else if (signingSecret && signingSecret.length < MIN_INTEGRATION_KEY_LENGTH) {
      fatal.push(
        `WEBHOOK_SIGNING_SECRET must be at least ${MIN_INTEGRATION_KEY_LENGTH} ` +
          `characters in production (got ${signingSecret.length}); use a ` +
          "high-entropy random secret",
      );
    }

    if (!hasRawPayloadKey) {
      fatal.push(
        "WEBHOOK_RAW_KEY is required in production; set a dedicated " +
          `encryption key of at least ${MIN_INTEGRATION_KEY_LENGTH} characters ` +
          "(independent from WEBHOOK_SIGNING_SECRET)",
      );
    } else if (rawPayloadKey && rawPayloadKey.length < MIN_INTEGRATION_KEY_LENGTH) {
      fatal.push(
        `WEBHOOK_RAW_KEY must be at least ${MIN_INTEGRATION_KEY_LENGTH} ` +
          `characters in production (got ${rawPayloadKey.length}); use a ` +
          "high-entropy random key",
      );
    }
  } else {
    if (!hasSigningSecret) {
      warnings.push(
        "WEBHOOK_SIGNING_SECRET is unset; using the development webhook " +
          "signing default (never use this default in production)",
      );
    }
    if (!hasRawPayloadKey) {
      warnings.push(
        "WEBHOOK_RAW_KEY is unset; using the development raw payload " +
          "encryption default (never use this default in production)",
      );
    }
  }

  if (
    hasText(signingSecret) &&
    hasText(rawPayloadKey) &&
    signingSecret === rawPayloadKey
  ) {
    fatal.push(
      "WEBHOOK_SIGNING_SECRET and WEBHOOK_RAW_KEY must be different values; " +
        "the webhook signing secret must never double as the raw payload " +
        "encryption key",
    );
  }

  return { fatal, warnings };
}

/** Throws with a combined message when the environment has fatal problems. */
export function assertRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { fatal, warnings } = validateRuntimeConfig(env);
  for (const warning of warnings) {
    console.warn(`[config] warning: ${warning}`);
  }
  if (fatal.length > 0) {
    throw new Error(
      "Refusing to start with an unsafe configuration:\n" +
        fatal.map((problem) => `  - ${problem}`).join("\n"),
    );
  }
}
