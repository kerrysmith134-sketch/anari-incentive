import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Pool, type PoolClient } from "pg";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const root = process.cwd();
const migrationsDirValue = process.env.MIGRATIONS_DIR;
const migrationsDir = migrationsDirValue
  ? (isAbsolute(migrationsDirValue) ? migrationsDirValue : resolve(root, migrationsDirValue))
  : join(root, "db", "migrations");
const pool = new Pool({ connectionString: databaseUrl });

// A session-level lock serializes migration runners even when two release jobs
// start at the same time. The lock is held on the same connection used to read
// schema_migrations and to apply each migration.
const MIGRATION_LOCK_SQL = `
  SELECT pg_advisory_lock(
    hashtext('anari-incentive'),
    hashtext('schema-migrations')
  )
`;
const MIGRATION_UNLOCK_SQL = `
  SELECT pg_advisory_unlock(
    hashtext('anari-incentive'),
    hashtext('schema-migrations')
  )
`;

type MigrationFile = {
  file: string;
  version: string;
  ordinal: number;
  checksum: string;
  sql: string;
};

function isIgnorableEnvelopeLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length === 0 || trimmed.startsWith("--");
}

/**
 * Migration files may declare their own BEGIN/COMMIT envelope. Executing those
 * files verbatim inside the runner's transaction causes PostgreSQL's inner
 * COMMIT to end the transaction before schema_migrations is inserted.
 *
 * Strip only a matching first/last top-level envelope. The runner then owns the
 * single transaction containing both the migration DDL/data and its checksum
 * ledger row. Historical file bytes (and therefore their checksums) stay
 * unchanged.
 */
function stripOuterTransactionEnvelope(sql: string, file: string): string {
  const lines = sql.split(/\r?\n/);
  let first = 0;
  while (first < lines.length && isIgnorableEnvelopeLine(lines[first]!)) {
    first += 1;
  }
  let last = lines.length - 1;
  while (last >= 0 && isIgnorableEnvelopeLine(lines[last]!)) {
    last -= 1;
  }

  const hasBegin = first <= last && /^BEGIN\s*;$/i.test(lines[first]!.trim());
  const hasCommit = first <= last && /^COMMIT\s*;$/i.test(lines[last]!.trim());
  if (hasBegin !== hasCommit) {
    throw new Error(
      `migration ${file} has an incomplete outer transaction envelope (BEGIN/COMMIT must be paired)`,
    );
  }

  if (hasBegin && hasCommit) {
    lines[first] = "";
    lines[last] = "";
  }
  return lines.join("\n");
}

function migrationOrdinal(file: string): number {
  const prefix = file.split("_")[0] ?? "";
  if (!/^\d+$/.test(prefix)) {
    throw new Error(`migration filename has an invalid numeric prefix: ${file}`);
  }
  return Number(prefix);
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original migration failure; a broken connection is discarded
    // by release() and PostgreSQL will roll back the open transaction.
  }
}

const client = await pool.connect();
let lockAcquired = false;
try {
  await client.query(MIGRATION_LOCK_SQL);
  lockAcquired = true;

  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      filename text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const allFiles = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .map((file) => ({
      file,
      ordinal: migrationOrdinal(file),
    }))
    .sort((a, b) => a.ordinal - b.ordinal || a.file.localeCompare(b.file));

  if (allFiles.length === 0) {
    throw new Error(`no SQL migrations found in ${migrationsDir}`);
  }
  for (let index = 1; index < allFiles.length; index += 1) {
    if (allFiles[index - 1]!.ordinal === allFiles[index]!.ordinal) {
      throw new Error(
        `duplicate migration ordinal ${allFiles[index]!.ordinal}: ${allFiles[index - 1]!.file}, ${allFiles[index]!.file}`,
      );
    }
  }

  const untilIndex = process.argv.indexOf("--until");
  const untilValue =
    untilIndex >= 0 ? (process.argv[untilIndex + 1] ?? "") : undefined;
  if (untilValue !== undefined && !/^\d+$/.test(untilValue)) {
    throw new Error(`--until must be a numeric migration prefix (got "${untilValue}")`);
  }
  const until = untilValue === undefined ? undefined : Number(untilValue);

  const migrations: MigrationFile[] = allFiles.map(({ file, ordinal }) => {
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    return {
      file,
      version: file.replace(/\.sql$/, ""),
      ordinal,
      checksum: createHash("sha256").update(sql).digest("hex"),
      sql,
    };
  });

  const { rows } = await client.query<{
    version: string;
    filename: string;
    checksum: string;
  }>(
    "SELECT version, filename, checksum FROM schema_migrations ORDER BY version",
  );
  const applied = new Map(rows.map((row) => [row.version, row]));

  // Refuse to run an older checkout against a database containing migrations
  // that this checkout cannot identify. Also verify every applied checksum,
  // not just files selected by --until.
  const knownVersions = new Set(migrations.map((migration) => migration.version));
  const unknown = [...applied.keys()].filter((version) => !knownVersions.has(version));
  if (unknown.length > 0) {
    throw new Error(
      `database contains migration(s) absent from this checkout: ${unknown.join(", ")}`,
    );
  }
  for (const migration of migrations) {
    const existing = applied.get(migration.version);
    if (existing && existing.checksum !== migration.checksum) {
      throw new Error(
        `migration ${migration.file} was modified after being applied (checksum mismatch)`,
      );
    }
  }

  const highestAppliedOrdinal = Math.max(
    0,
    ...migrations
      .filter((migration) => applied.has(migration.version))
      .map((migration) => migration.ordinal),
  );
  const gaps = migrations
    .filter((migration) =>
      migration.ordinal < highestAppliedOrdinal && !applied.has(migration.version),
    )
    .map((migration) => migration.version);
  if (gaps.length > 0) {
    throw new Error(
      `schema_migrations is not a contiguous prefix; missing earlier migration(s): ${gaps.join(", ")}`,
    );
  }
  if (until !== undefined && highestAppliedOrdinal > until) {
    throw new Error(
      `database already contains migration prefix ${highestAppliedOrdinal}, which is newer than --until ${until}`,
    );
  }

  const pending = migrations.filter(
    (migration) =>
      !applied.has(migration.version) &&
      (until === undefined || migration.ordinal <= until),
  );
  const attestationMigration = migrations.find((migration) => migration.ordinal === 138);
  const attestationSelected = Boolean(attestationMigration && (until === undefined || until >= 138));
  const attestationKey = process.env.EQUITY_ARTIFACT_ATTESTATION_KEY;
  if (attestationSelected && (!attestationKey || !/^[a-f0-9]{64}$/i.test(attestationKey))) {
    throw new Error("EQUITY_ARTIFACT_ATTESTATION_KEY must be provisioned as a 32-byte key encoded in 64 hex characters before applying migration 138");
  }
  if (until !== undefined) {
    const selected = migrations.filter((migration) => migration.ordinal <= until);
    console.log(
      `--until ${until}: applying ${pending.length} pending of ${selected.length} selected / ${migrations.length} total migrations`,
    );
  }

  for (const migration of pending) {
    await client.query("BEGIN");
    try {
      const executableSql = stripOuterTransactionEnvelope(
        migration.sql,
        migration.file,
      );
      await client.query(executableSql);
      await client.query(
        `INSERT INTO schema_migrations (version, filename, checksum)
         VALUES ($1,$2,$3)`,
        [migration.version, migration.file, migration.checksum],
      );
      await client.query("COMMIT");
      console.log(`applied ${migration.file}`);
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    }
  }

  if (attestationSelected) {
    // Provision once. A normal deploy/re-run must never rotate the HMAC key:
    // old and new API replicas may overlap, and an unversioned key change
    // would make the database accept only one replica's attestations.
    const provisioned = await client.query(
      `INSERT INTO equity_artifact_attestation_keyring (singleton, hmac_key)
       VALUES (true, decode($1, 'hex'))
       ON CONFLICT (singleton) DO NOTHING
       RETURNING singleton`,
      [attestationKey],
    );
    if (provisioned.rowCount === 1) {
      console.log("equity artifact attestation keyring initialized (key material not logged)");
    } else {
      // Compare inside PostgreSQL so the migrator never needs to return the
      // existing key bytes to application code or logs.
      const { rows: keyringRows } = await client.query<{ key_matches: boolean }>(
        `SELECT hmac_key = decode($1, 'hex') AS key_matches
           FROM equity_artifact_attestation_keyring
          WHERE singleton = true`,
        [attestationKey],
      );
      if (keyringRows[0]?.key_matches !== true) {
        throw new Error(
          "EQUITY_ARTIFACT_ATTESTATION_KEY does not match the provisioned database keyring; automatic rotation is forbidden. Use a separately reviewed, versioned re-attestation procedure.",
        );
      }
      console.log("equity artifact attestation keyring verified unchanged (no rotation)");
    }
  }
  console.log(
    `migrations complete (applied ${pending.length}; database at ${Math.max(highestAppliedOrdinal, ...pending.map((migration) => migration.ordinal))})`,
  );
} finally {
  if (lockAcquired) {
    try {
      await client.query(MIGRATION_UNLOCK_SQL);
    } catch {
      // If the connection is already broken, PostgreSQL releases the
      // session-level advisory lock when the backend exits.
    }
  }
  client.release();
  await pool.end();
}
