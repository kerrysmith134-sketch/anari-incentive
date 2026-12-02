import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";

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

const seedDir = join(process.cwd(), "db", "seed");

try {
  // Validate the application role before any seed SQL mutates demo/business data.
  await assertAppRole();

  for (const file of readdirSync(seedDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    console.log(`seeding ${file}`);
    await pool.query(readFileSync(join(seedDir, file), "utf8"));
  }
  console.log("seed complete");
} finally {
  await pool.end();
}
