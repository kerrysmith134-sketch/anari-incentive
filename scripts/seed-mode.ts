export type SeedMode = "demo" | "verify-only";

/**
 * Demo seed SQL contains fixed demo tenant IDs, employees and published sample
 * policies. It must never be selected by a production-like deployment.
 *
 * Production/Staging in production mode uses verify-only: validate the
 * pre-provisioned least-privilege app role, but execute no seed SQL.
 */
export function resolveSeedMode(
  env: NodeJS.ProcessEnv = process.env,
): SeedMode {
  const requested = env.SEED_MODE?.trim();

  if (!requested) {
    if (env.NODE_ENV === "development") return "demo";
    throw new Error(
      "SEED_MODE must be explicit outside development; use SEED_MODE=verify-only in production or SEED_MODE=demo only for local development",
    );
  }

  if (requested === "demo") {
    if (env.NODE_ENV !== "development") {
      throw new Error("SEED_MODE=demo is allowed only when NODE_ENV=development");
    }
    return "demo";
  }

  if (requested === "verify-only") {
    if (env.NODE_ENV !== "production") {
      throw new Error("SEED_MODE=verify-only requires NODE_ENV=production");
    }
    return "verify-only";
  }

  throw new Error(
    `unsupported SEED_MODE ${JSON.stringify(requested)}; expected "demo" or "verify-only"`,
  );
}
