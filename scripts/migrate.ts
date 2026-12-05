import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Pool, type PoolClient } from "pg";
import { assertSettlementGoHistoryIntegrity } from "./settlement-go-history.js";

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

  // Validate an existing keyring BEFORE running any pending migrations. A bad
  // release secret must not let later DDL commit and only fail at process exit.
  // Also fail closed when migration 138 and its keyring table/row disagree:
  // silently creating a replacement key would invalidate every prior HMAC.
  if (attestationSelected && attestationMigration) {
    const { rows: tableRows } = await client.query<{ present: boolean }>(
      "SELECT to_regclass('public.equity_artifact_attestation_keyring') IS NOT NULL AS present",
    );
    const keyringExists = tableRows[0]?.present === true;
    const migrationAlreadyApplied = applied.has(attestationMigration.version);
    if (keyringExists !== migrationAlreadyApplied) {
      throw new Error(
        "equity artifact attestation keyring state does not match migration 138; refusing automatic repair",
      );
    }
    if (keyringExists) {
      const { rows: keyringRows } = await client.query<{
        row_count: number;
        key_matches: boolean;
      }>(
        "SELECT count(*)::int AS row_count, coalesce(bool_and(hmac_key = decode($1, 'hex')), false) AS key_matches FROM public.equity_artifact_attestation_keyring",
        [attestationKey!],
      );
      if (keyringRows[0]?.row_count !== 1) {
        throw new Error(
          "equity artifact attestation keyring row is missing or ambiguous; automatic re-provisioning is forbidden",
        );
      }
      if (keyringRows[0]?.key_matches !== true) {
        throw new Error(
          "EQUITY_ARTIFACT_ATTESTATION_KEY does not match the provisioned database keyring; automatic rotation is forbidden. Use a separately reviewed, versioned re-attestation procedure.",
        );
      }
    }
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
      // Hold write-blocking table locks from the final legacy-history read
      // through HMAC backfill and trigger installation. This closes the
      // rolling-upgrade window in which an old API instance could append an
      // unchecked event after preflight but before migration 142 acquires DDL locks.
      if (migration.ordinal === 142) {
        // Freeze the signing key after re-validating it. An out-of-band DBA
        // rotation between the runner's initial key check and this migration
        // would otherwise backfill with a different key than the API holds.
        await client.query(
          "LOCK TABLE public.equity_artifact_attestation_keyring IN SHARE MODE",
        );
        const { rows: lockedKeyring } = await client.query<{
          row_count: number;
          key_matches: boolean;
        }>(
          "SELECT count(*)::int AS row_count, coalesce(bool_and(hmac_key = decode($1, 'hex')), false) AS key_matches FROM public.equity_artifact_attestation_keyring",
          [attestationKey!],
        );
        if (lockedKeyring[0]?.row_count !== 1 || lockedKeyring[0]?.key_matches !== true) {
          throw new Error(
            "EQUITY_ARTIFACT_ATTESTATION_KEY does not match the DBA keyring at migration 142 cutover; refusing HMAC backfill",
          );
        }
        await client.query(
          "LOCK TABLE public.settlement_go_decisions, public.settlement_go_events IN SHARE MODE",
        );
        const { rows: decisions } = await client.query(
          `SELECT id, tenant_id, version, status, pilot_acceptance_run_id,
                  cycle_id, report_hash, source_snapshot_hash, evidence_manifest_hash,
                  legal_entity_refs, currencies, payout_scopes, effective_from,
                  expires_at, requested_by, requested_at, finance_approved_by,
                  management_approved_by, legal_approved_by, rejected_by,
                  rejected_stage, rejection_reason, revoked_by, revoke_reason, created_at
             FROM settlement_go_decisions
            ORDER BY tenant_id, id`,
        );
        const { rows: events } = await client.query(
          `SELECT tenant_id, decision_id, sequence, event_type, actor_person_id,
                  actor_role, payload, previous_hash, event_hash, created_at
             FROM settlement_go_events
            ORDER BY tenant_id, decision_id, sequence`,
        );
        assertSettlementGoHistoryIntegrity(decisions, events);
        console.log(
          `D-07 migration preflight OK (${decisions.length} decisions / ${events.length} events; hashes, actors, scopes and states verified)`,
        );
      }
      const executableSql = stripOuterTransactionEnvelope(
        migration.sql,
        migration.file,
      );
      await client.query(executableSql);
      if (attestationSelected && migration.ordinal === 138) {
        // Schema, migration ledger and initial signing key commit atomically.
        const { rowCount } = await client.query(
          "INSERT INTO public.equity_artifact_attestation_keyring (singleton, hmac_key) VALUES (true, decode($1, 'hex'))",
          [attestationKey!],
        );
        if (rowCount !== 1) {
          throw new Error("equity artifact attestation keyring was not initialized atomically");
        }
      }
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
    const { rows: keyringRows } = await client.query<{ row_count: number; key_matches: boolean }>(
      "SELECT count(*)::int AS row_count, coalesce(bool_and(hmac_key = decode($1, 'hex')), false) AS key_matches FROM public.equity_artifact_attestation_keyring",
      [attestationKey!],
    );
    if (keyringRows[0]?.row_count !== 1 || keyringRows[0]?.key_matches !== true) {
      throw new Error("equity artifact attestation keyring failed post-migration verification");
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
