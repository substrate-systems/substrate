/**
 * Database migration runner for Hosted Backup.
 *
 * Reads migrations/*.sql in filename order and applies any that have not yet
 * been recorded in the schema_migrations tracking table. The tracking table
 * itself is created by this script on first invocation, not by a numbered
 * migration file (avoids the chicken-and-egg of a migration that creates the
 * migrations table).
 *
 * Statements within a migration file are split on `;` boundaries and run
 * sequentially. Each FILE is treated as the unit of recording: either every
 * statement applied successfully and the row was inserted, or the run aborts
 * and the file is left to be retried.
 *
 * A caller that names a commit (`--commit <sha>`) also records that commit's
 * schema release once the migrations and the grants script have succeeded, and
 * records each commit of `--superseded <sha,sha,...>` as superseded. A run that
 * names no commit records nothing. `--record-superseded` records the listed
 * commits and applies nothing; the release job uses it for a run whose commit
 * is no longer the tip of the default branch.
 *
 * Usage:
 *   tsx scripts/migrate.ts        # apply pending migrations
 *   tsx scripts/migrate.ts --dry  # list pending migrations without applying
 *   tsx scripts/migrate.ts --commit <sha> [--superseded <sha,sha,...>]
 *   tsx scripts/migrate.ts --record-superseded --superseded <sha,sha,...>
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, type ClientBase } from "pg";

const DEFAULT_MIGRATIONS_DIR = resolve(process.cwd(), "migrations");
const DEFAULT_GRANTS_FILE = resolve(process.cwd(), "scripts/exomem-cloud-grants.sql");
const MIGRATION_LOCK_NAMESPACE = 0x45584f4d; // "EXOM"
const MIGRATION_LOCK_ID = 0x454d; // "EM"
const RELEASE_A_MIGRATION = "0040_backup_version_commit.sql";

type Sql = Pick<ClientBase, "query">;

// The format of a git commit hash is fixed by git, so a pattern checks it.
const FULL_COMMIT_HASH = /^[0-9a-f]{40}$/;

export function assertCommitHash(value: string, label: string): void {
  if (!FULL_COMMIT_HASH.test(value)) {
    throw new Error(`${label} must be a full 40-character commit hash`);
  }
}

/**
 * `DATABASE_MIGRATION_URL`, when set, names PgBouncer's session-mode alias
 * (design D7): the schema-owning connection this runner holds a session-level
 * advisory lock on, which transaction-mode pooling would leak. An explicit
 * `databaseUrl` argument (the test seam) always wins; otherwise, with the env
 * var unset, behaviour is unchanged from before it existed.
 */
function getClient(databaseUrl?: string): Client {
  const url = databaseUrl ?? process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set");
  }
  return new Client({ connectionString: url });
}

/**
 * Applies scripts/exomem-cloud-grants.sql as one statement batch (the simple
 * query protocol runs a multi-statement string, including a dollar-quoted DO
 * block, as one implicit transaction). Idempotent and role-existence-gated —
 * see the script's own header — so this is safe to run on every invocation,
 * including a database that has not yet provisioned any Cloud role.
 */
async function applyGrants(sql: Sql, grantsFile: string): Promise<void> {
  if (!existsSync(grantsFile)) return;
  const content = readFileSync(grantsFile, "utf8");
  await sql.query("BEGIN");
  try {
    await sql.query(content);
    await sql.query("COMMIT");
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
}

async function ensureTrackingTable(sql: Sql): Promise<void> {
  await sql.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function getAppliedVersions(sql: Sql): Promise<Set<string>> {
  const { rows } = await sql.query<{ version: string }>("SELECT version FROM schema_migrations");
  return new Set((rows as Array<{ version: string }>).map((r) => r.version));
}

function listMigrationFiles(migrationsDir: string): string[] {
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));
}

function splitStatements(sqlText: string): string[] {
  const statements: string[] = [];
  let statement = "";
  let inSingleQuote = false;
  let dollarQuote: string | null = null;

  for (let index = 0; index < sqlText.length; index += 1) {
    const character = sqlText[index];
    if (dollarQuote) {
      if (sqlText.startsWith(dollarQuote, index)) {
        statement += dollarQuote;
        index += dollarQuote.length - 1;
        dollarQuote = null;
      } else {
        statement += character;
      }
      continue;
    }
    if (inSingleQuote) {
      statement += character;
      if (character === "'") {
        if (sqlText[index + 1] === "'") {
          statement += sqlText[index + 1];
          index += 1;
        } else {
          inSingleQuote = false;
        }
      }
      continue;
    }
    if (character === "'") {
      inSingleQuote = true;
      statement += character;
      continue;
    }
    if (character === "-" && sqlText[index + 1] === "-") {
      const newline = sqlText.indexOf("\n", index + 2);
      if (newline < 0) break;
      statement += "\n";
      index = newline;
      continue;
    }
    if (character === "$") {
      const opening = sqlText.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
      if (opening) {
        dollarQuote = opening;
        statement += opening;
        index += opening.length - 1;
        continue;
      }
    }
    if (character === ";") {
      const trimmed = statement.trim();
      if (trimmed) statements.push(trimmed);
      statement = "";
      continue;
    }
    statement += character;
  }
  const trimmed = statement.trim();
  if (trimmed) statements.push(trimmed);
  return statements;
}

async function applyFile(sql: Sql, migrationsDir: string, filename: string): Promise<void> {
  const filePath = join(migrationsDir, filename);
  const content = readFileSync(filePath, "utf8");
  const statements = splitStatements(content);
  await sql.query("BEGIN");
  try {
    for (const statement of statements) {
      await sql.query(statement, []);
    }
    await sql.query("INSERT INTO schema_migrations (version) VALUES ($1)", [filename]);
    await sql.query("COMMIT");
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
}

/**
 * Writes the schema release of `commit` and each superseded commit, in one
 * transaction. A commit that already has a row keeps it, so a restarted run
 * of a released commit leaves it released. The table is the schema owner's
 * to write (migration 0101's guard).
 */
async function recordSchemaReleases(
  sql: Sql,
  commit: string | undefined,
  superseded: readonly string[]
): Promise<void> {
  if ((await sql.query("SELECT to_regclass('schema_releases') AS name")).rows[0]?.name === null) {
    // A stale run can reach a database that migration 0101 has not reached yet.
    // No release can exist there, so there is nothing to supersede.
    console.log("[migrate] schema_releases does not exist yet; nothing to record");
    return;
  }
  await sql.query("BEGIN");
  try {
    if (commit !== undefined) {
      await sql.query(
        "INSERT INTO schema_releases (commit_sha, status) VALUES ($1, 'released') ON CONFLICT (commit_sha) DO NOTHING",
        [commit]
      );
    }
    if (superseded.length > 0) {
      await sql.query(
        "INSERT INTO schema_releases (commit_sha, status) SELECT sha, 'superseded' FROM unnest($1::text[]) AS sha ON CONFLICT (commit_sha) DO NOTHING",
        [superseded]
      );
    }
    await sql.query("COMMIT");
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
  console.log(
    `[migrate] recorded ${commit === undefined ? "no release" : `release ${commit}`} and ${superseded.length} superseded commit${superseded.length === 1 ? "" : "s"}`
  );
}

/** Reads `--name value` or `--name=value`; undefined when the flag is absent. */
function flagValue(argv: readonly string[], name: string): string | undefined {
  const index = argv.findIndex((argument) => argument === name || argument.startsWith(`${name}=`));
  if (index < 0) return undefined;
  const argument = argv[index]!;
  const value = argument.includes("=") ? argument.slice(name.length + 1) : argv[index + 1];
  if (!value) throw new Error(`${name} needs a value`);
  return value;
}

/**
 * Apply all pending migrations (or list them, if `dry: true`).
 *
 * Exported so tests call the same code path as the release job. Throws on any
 * migration failure so callers can decide on a non-zero exit.
 */
export async function applyMigrations(
  opts: {
    dry?: boolean;
    databaseUrl?: string;
    migrationsDir?: string;
    grantsFile?: string;
    /** Records this commit's schema release after the grants script succeeds. */
    commit?: string;
    /** Commits that a newer schema release overtook; recorded as superseded. */
    supersededCommits?: readonly string[];
    /** Records `supersededCommits` and applies nothing. */
    recordSupersededOnly?: boolean;
  } = {}
): Promise<void> {
  const {
    dry = false,
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    grantsFile = DEFAULT_GRANTS_FILE,
    supersededCommits = [],
  } = opts;
  // A malformed commit fails before the runner connects.
  if (opts.commit !== undefined) assertCommitHash(opts.commit, "commit");
  for (const commit of supersededCommits) assertCommitHash(commit, "superseded commit");
  if (opts.recordSupersededOnly && (opts.commit !== undefined || supersededCommits.length === 0)) {
    throw new Error("recording superseded commits takes a list of them and no commit");
  }
  const client = getClient(opts.databaseUrl);
  await client.connect();
  let locked = false;
  try {
    if (opts.recordSupersededOnly) {
      await recordSchemaReleases(client, undefined, supersededCommits);
      return;
    }
    // A session lock is held on this dedicated connection across the applied
    // version recheck and every per-file transaction. A crashed runner drops
    // the connection and releases it automatically.
    await client.query("SELECT pg_advisory_lock($1, $2)", [
      MIGRATION_LOCK_NAMESPACE,
      MIGRATION_LOCK_ID,
    ]);
    locked = true;
    await ensureTrackingTable(client);
    const applied = await getAppliedVersions(client);
    const all = listMigrationFiles(migrationsDir);
    const pending = all.filter((name) => !applied.has(name));

    if (
      !dry &&
      pending.includes(RELEASE_A_MIGRATION) &&
      process.env.CONFIRM_ENDSTATE_CLOUD_RELEASE_A !== "yes"
    ) {
      throw new Error(
        `${RELEASE_A_MIGRATION} is a controlled Release-A migration; set CONFIRM_ENDSTATE_CLOUD_RELEASE_A=yes only for the approved rollout`
      );
    }

    if (pending.length === 0) {
      console.log(`[migrate] up to date — ${all.length} migrations applied`);
    } else {
      console.log(
        `[migrate] ${pending.length} pending migration${pending.length === 1 ? "" : "s"}:`
      );
      for (const name of pending) console.log(`  - ${name}`);

      if (dry) {
        console.log("[migrate] --dry: not applying");
      } else {
        for (const name of pending) {
          process.stdout.write(`[migrate] applying ${name} ... `);
          try {
            await applyFile(client, migrationsDir, name);
            console.log("ok");
          } catch (err) {
            console.log("FAIL");
            throw new Error(
              `migration ${name} failed: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        console.log("[migrate] done");
      }
    }

    // Grants are applied after every non-dry run, whether or not any
    // migration file was pending — a database that just gained the
    // exomem_cellctl or exomem_gateway role (D7) needs its grants applied on
    // the next ordinary migration run, not only alongside a schema change.
    if (!dry) {
      process.stdout.write("[migrate] applying grants ... ");
      try {
        await applyGrants(client, grantsFile);
        // The separate additive access contract also supports the controller's pinned fixtures.
        if (grantsFile === DEFAULT_GRANTS_FILE)
          await applyGrants(
            client,
            resolve(process.cwd(), "scripts/exomem-cloud-access-grants.sql")
          );
        console.log("ok");
      } catch (err) {
        console.log("FAIL");
        throw new Error(`grants failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Only a run whose migrations and grants both succeeded reaches this line.
      if (opts.commit !== undefined) {
        await recordSchemaReleases(client, opts.commit, supersededCommits);
      }
    }
  } finally {
    if (locked) {
      await client
        .query("SELECT pg_advisory_unlock($1, $2)", [MIGRATION_LOCK_NAMESPACE, MIGRATION_LOCK_ID])
        .catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}

// CLI entry point. Only runs when invoked directly (`tsx scripts/migrate.ts`),
// not when a test imports the module. Standard ESM idiom: compare
// process.argv[1] against the file path of this module.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  (async () => {
    await applyMigrations({
      dry: argv.includes("--dry"),
      commit: flagValue(argv, "--commit"),
      supersededCommits: flagValue(argv, "--superseded")?.split(",").filter(Boolean),
      recordSupersededOnly: argv.includes("--record-superseded"),
    });
  })().catch((err) => {
    console.error("[migrate] runner error:", err);
    process.exit(1);
  });
}
