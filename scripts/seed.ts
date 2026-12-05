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
  const { rows } = await pool.query<AppRoleState>(
    `SELECT
       role.rolsuper,
       role.rolcanlogin,
       role.rolinherit,
       role.rolcreatedb,
       role.rolcreaterole,
       role.rolreplication,
       role.rolbypassrls,
       EXISTS (
         SELECT 1 FROM pg_auth_members membership
          WHERE membership.member = role.oid
       ) AS "hasMemberships",
       (
         EXISTS (
           SELECT 1
             FROM pg_db_role_setting setting_row
             CROSS JOIN LATERAL unnest(setting_row.setconfig) AS config(setting)
            WHERE setting_row.setrole IN (0, role.oid)
              AND setting_row.setdatabase IN (
                0,
                (SELECT db.oid FROM pg_database db WHERE db.datname = current_database())
              )
              AND (
                config.setting LIKE 'app.platform_admin=%'
                OR config.setting LIKE 'app.tenant_id=%'
              )
         )
         OR NULLIF(current_setting('app.platform_admin', true), '') IS NOT NULL
         OR NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL
       ) AS "hasPersistentRlsContext"
       FROM pg_roles role
      WHERE role.rolname = 'anari_app'`,
  );
  return rows[0];
}

async function ensureRuntimeRolePrivileges(): Promise<void> {
  const client = await pool.connect();
  try {
    // Match the least-privilege DML surface previously granted by the demo
    // SQL, but keep the HMAC keyring DBA-only.
    await client.query("GRANT USAGE ON SCHEMA public TO anari_app");
    await client.query(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anari_app",
    );
    await client.query(
      "GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO anari_app",
    );
    // Migrations must use a stable owner/migrator role. These defaults ensure
    // tables and sequences created by that same role in later releases are
    // available to the runtime role without granting it DDL capabilities.
    await client.query(`DO $default_app_privileges$
    DECLARE
      owner_role text := current_user;
    BEGIN
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO anari_app',
        owner_role
      );
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO anari_app',
        owner_role
      );
    END
    $default_app_privilegesimport { readFileSync, readdirSync } from "node:fs";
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
  const { rows } = await pool.query<AppRoleState>(
    `SELECT
       role.rolsuper,
       role.rolcanlogin,
       role.rolinherit,
       role.rolcreatedb,
       role.rolcreaterole,
       role.rolreplication,
       role.rolbypassrls,
       EXISTS (
         SELECT 1 FROM pg_auth_members membership
          WHERE membership.member = role.oid
       ) AS "hasMemberships",
       (
         EXISTS (
           SELECT 1
             FROM pg_db_role_setting setting_row
             CROSS JOIN LATERAL unnest(setting_row.setconfig) AS config(setting)
            WHERE setting_row.setrole IN (0, role.oid)
              AND setting_row.setdatabase IN (
                0,
                (SELECT db.oid FROM pg_database db WHERE db.datname = current_database())
              )
              AND (
                config.setting LIKE 'app.platform_admin=%'
                OR config.setting LIKE 'app.tenant_id=%'
              )
         )
         OR NULLIF(current_setting('app.platform_admin', true), '') IS NOT NULL
         OR NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL
       ) AS "hasPersistentRlsContext"
       FROM pg_roles role
      WHERE role.rolname = 'anari_app'`,
  );
  return rows[0];
}

);
    // Migration 138's HMAC key is DBA-only even though ordinary business
    // tables receive runtime DML grants.
    await client.query(`DO $protect_equity_keyring$
    BEGIN
      IF to_regclass('public.equity_artifact_attestation_keyring') IS NOT NULL THEN
        REVOKE ALL ON TABLE public.equity_artifact_attestation_keyring FROM PUBLIC;
        REVOKE ALL ON TABLE public.equity_artifact_attestation_keyring FROM anari_app;
      END IF;
    END
    $protect_equity_keyringimport { readFileSync, readdirSync } from "node:fs";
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
  const { rows } = await pool.query<AppRoleState>(
    `SELECT
       role.rolsuper,
       role.rolcanlogin,
       role.rolinherit,
       role.rolcreatedb,
       role.rolcreaterole,
       role.rolreplication,
       role.rolbypassrls,
       EXISTS (
         SELECT 1 FROM pg_auth_members membership
          WHERE membership.member = role.oid
       ) AS "hasMemberships",
       (
         EXISTS (
           SELECT 1
             FROM pg_db_role_setting setting_row
             CROSS JOIN LATERAL unnest(setting_row.setconfig) AS config(setting)
            WHERE setting_row.setrole IN (0, role.oid)
              AND setting_row.setdatabase IN (
                0,
                (SELECT db.oid FROM pg_database db WHERE db.datname = current_database())
              )
              AND (
                config.setting LIKE 'app.platform_admin=%'
                OR config.setting LIKE 'app.tenant_id=%'
              )
         )
         OR NULLIF(current_setting('app.platform_admin', true), '') IS NOT NULL
         OR NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL
       ) AS "hasPersistentRlsContext"
       FROM pg_roles role
      WHERE role.rolname = 'anari_app'`,
  );
  return rows[0];
}

);
  } finally {
    client.release();
  }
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

try {
  // Verify the least-privilege runtime role in every mode, including production.
  await assertAppRole();

  if (seedMode === "verify-only") {
    // Migrations own system-level schema/control-account bootstrap. Tenant
    // policies, people and business data must be provisioned through approved
    // tenant-scoped workflows, never through the fixed-ID demo SQL files.
    await ensureRuntimeRolePrivileges();
    console.log(
      "production seed verification complete; runtime ACLs applied; no demo/business seed SQL files were executed",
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
        console.log(`seeding demo fixture ${file}`);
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
