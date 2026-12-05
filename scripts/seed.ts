import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { resolveSeedMode } from "./seed-mode.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const isProduction = process.env.NODE_ENV === "production";
const allowDevAppRoleBootstrap =
  process.env.ALLOW_DEV_APP_ROLE_BOOTSTRAP === "true";

if (
  allowDevAppRoleBootstrap &&
  process.env.NODE_ENV !== "development"
) {
  throw new Error(
    "ALLOW_DEV_APP_ROLE_BOOTSTRAP is allowed only when NODE_ENV=development",
  );
}

// Resolve this before opening a connection or reading any SQL file. Unknown or
// implicit production modes must fail before any database mutation is possible.
const seedMode = resolveSeedMode(process.env);

type AppRoleState = {
  rolsuper: boolean;
  rolcanlogin: boolean;
  rolinherit: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  hasMemberships: boolean;
  hasPersistentRlsContext: boolean;
};

const pool = new Pool({ connectionString: databaseUrl });

async function readAppRole(): Promise<AppRoleState | undefined> {
  const sql = [
    "SELECT",
    "  role.rolsuper,",
    "  role.rolcanlogin,",
    "  role.rolinherit,",
    "  role.rolcreatedb,",
    "  role.rolcreaterole,",
    "  role.rolreplication,",
    "  role.rolbypassrls,",
    "  EXISTS (",
    "    SELECT 1 FROM pg_auth_members membership",
    "    WHERE membership.member = role.oid",
    "  ) AS \"hasMemberships\",",
    "  (",
    "    EXISTS (",
    "      SELECT 1",
    "      FROM pg_db_role_setting setting_row",
    "      CROSS JOIN LATERAL unnest(setting_row.setconfig) AS config(setting)",
    "      WHERE setting_row.setrole IN (0, role.oid)",
    "        AND setting_row.setdatabase IN (",
    "          0,",
    "          (SELECT db.oid FROM pg_database db WHERE db.datname = current_database())",
    "        )",
    "        AND (",
    "          config.setting LIKE 'app.platform_admin=%'",
    "          OR config.setting LIKE 'app.tenant_id=%'",
    "        )",
    "    )",
    "    OR NULLIF(current_setting('app.platform_admin', true), '') IS NOT NULL",
    "    OR NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL",
    "  ) AS \"hasPersistentRlsContext\"",
    "FROM pg_roles role",
    "WHERE role.rolname = 'anari_app'",
  ].join("\n");
  const { rows } = await pool.query<AppRoleState>(sql);
  return rows[0];
}

async function assertAppRole(): Promise<void> {
  let role = await readAppRole();

  if (!role && allowDevAppRoleBootstrap) {
    if (isProduction) {
      throw new Error(
        "development app-role bootstrap is never allowed in production",
      );
    }
    console.warn(
      "Creating the local development-only anari_app role because ALLOW_DEV_APP_ROLE_BOOTSTRAP=true",
    );
    await pool.query(
      "CREATE ROLE anari_app LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'anari_app'",
    );
    role = await readAppRole();
  }

  if (!role) {
    throw new Error(
      "anari_app role is missing; provision it with a DBA before seeding. Local development may explicitly set ALLOW_DEV_APP_ROLE_BOOTSTRAP=true; never set that flag in production",
    );
  }

  if (
    role.rolsuper ||
    !role.rolcanlogin ||
    !role.rolinherit ||
    role.rolcreatedb ||
    role.rolcreaterole ||
    role.rolreplication ||
    role.rolbypassrls ||
    role.hasMemberships ||
    role.hasPersistentRlsContext
  ) {
    throw new Error(
      "anari_app must be LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS, have no role memberships, and have no persistent app.platform_admin/app.tenant_id defaults; provision or repair it with a DBA before seeding",
    );
  }
}

/**
 * Production/Staging must not execute fixed-ID Demo SQL. This step only
 * refreshes current runtime ACLs after migrations have created their tables.
 * It deliberately excludes migration metadata and protected HMAC key material.
 */
async function ensureRuntimeRolePrivileges(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      // The migrator applies grants after the latest RLS migrations, as one
      // atomic ACL change so anari_app never observes the keyring grant.
      await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
      await client.query("GRANT USAGE ON SCHEMA public TO anari_app");
      await client.query(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anari_app",
      );
      await client.query(
        "GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO anari_app",
      );
      await client.query(
        "REVOKE ALL ON TABLE public.schema_migrations FROM anari_app",
      );

      const { rows } = await client.query<{ present: boolean }>(
        "SELECT to_regclass('public.equity_artifact_attestation_keyring') IS NOT NULL AS present",
      );
      if (rows[0]?.present === true) {
        await client.query(
          "REVOKE ALL ON TABLE public.equity_artifact_attestation_keyring FROM PUBLIC",
        );
        await client.query(
          "REVOKE ALL ON TABLE public.equity_artifact_attestation_keyring FROM anari_app",
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

try {
  // Verify the least-privilege runtime role in every mode, including production.
  await assertAppRole();

  if (seedMode === "verify-only") {
    // ACL refresh is not business-data seeding. Run this after each migration
    // batch so newly created application tables receive runtime privileges
    // only after their RLS policies have been installed.
    await ensureRuntimeRolePrivileges();
    console.log(
      "production seed verification complete; current runtime ACLs applied; no demo/business seed SQL files were executed",
    );
  } else {
    const seedDir = join(process.cwd(), "db", "seed");
    const files = readdirSync(seedDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();

    // Use one session for the full demo seed set. Each demo SQL file checks
    // this explicit session flag, preventing accidental direct execution.
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config('app.seed_mode', 'demo', false)");
      for (const file of files) {
        console.log("seeding demo fixture " + file);
        await client.query(readFileSync(join(seedDir, file), "utf8"));
      }
    } finally {
      client.release();
    }
    console.log("demo seed complete");
  }
} finally {
  await pool.end();
}
