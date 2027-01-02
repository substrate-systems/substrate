import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { TEST_ROLE_PASSWORD } from "./test-role-password";

// Schema releases (design D9): the table the release job writes and the
// production build reads, and how the migration runner records into it.

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const TEST_PASSWORD = TEST_ROLE_PASSWORD;
const FIRST = "1".repeat(40);
const SECOND = "2".repeat(40);
const THIRD = "3".repeat(40);

let adminPool: Pool | undefined;
let ownerPool: Pool | undefined;
let appPool: Pool | undefined;
let schema: string | undefined;
let ownerUrl: string;

function roleUrl(role: string): string {
  const url = new URL(databaseUrl!);
  url.username = role;
  url.password = TEST_PASSWORD;
  url.searchParams.set("options", `-c search_path=${schema},public`);
  return url.toString();
}

async function ensureRole(name: string): Promise<void> {
  await adminPool!.query(
    `DO $$
     BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${name}') THEN
         CREATE ROLE ${name} LOGIN PASSWORD '${TEST_PASSWORD}';
       ELSE
         ALTER ROLE ${name} WITH LOGIN PASSWORD '${TEST_PASSWORD}';
       END IF;
     END
     $$;`
  );
}

async function releases(): Promise<Array<{ commit_sha: string; status: string }>> {
  const { rows } = await ownerPool!.query(
    "SELECT commit_sha, status FROM schema_releases ORDER BY commit_sha"
  );
  return rows;
}

async function clearReleases(): Promise<void> {
  await ownerPool!.query("DELETE FROM schema_releases");
}

describe("schema releases PostgreSQL integration", { skip: !databaseUrl }, () => {
  before(async () => {
    schema = `schema_release_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    adminPool = new Pool({ connectionString: databaseUrl });
    await ensureRole("substrate_owner");
    await ensureRole("substrate_app");
    await adminPool.query(`CREATE SCHEMA "${schema}" AUTHORIZATION substrate_owner`);
    await adminPool.query(`GRANT USAGE ON SCHEMA "${schema}" TO substrate_app`);
    ownerUrl = roleUrl("substrate_owner");
    await applyMigrations({ databaseUrl: ownerUrl });
    ownerPool = new Pool({ connectionString: ownerUrl });
    appPool = new Pool({ connectionString: roleUrl("substrate_app") });
  });

  after(async () => {
    await appPool?.end();
    await ownerPool?.end();
    if (schema) await adminPool!.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await adminPool?.end();
  });

  it("lets the web app's role read schema releases and refuses every write, also when it holds the rights", async () => {
    await ownerPool!.query(
      "INSERT INTO schema_releases (commit_sha, status) VALUES ($1, 'released')",
      [FIRST]
    );
    try {
      const read = await appPool!.query(
        "SELECT status FROM schema_releases WHERE commit_sha = $1",
        [FIRST]
      );
      assert.deepEqual(read.rows, [{ status: "released" }]);

      const writes = [
        `INSERT INTO schema_releases (commit_sha, status) VALUES ('${SECOND}', 'released')`,
        `UPDATE schema_releases SET status = 'superseded' WHERE commit_sha = '${FIRST}'`,
        "DELETE FROM schema_releases",
        "TRUNCATE schema_releases",
      ];
      for (const write of writes) {
        await assert.rejects(appPool!.query(write), /permission denied/, write);
      }

      // The guard holds when a grants script gives the rights anyway.
      await ownerPool!.query(
        "GRANT INSERT, UPDATE, DELETE, TRUNCATE ON schema_releases TO substrate_app"
      );
      for (const write of writes) {
        await assert.rejects(appPool!.query(write), /EXOMEM_ROW_LOCKED/, write);
      }
      assert.deepEqual(await releases(), [{ commit_sha: FIRST, status: "released" }]);
    } finally {
      await ownerPool!.query(
        "REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON schema_releases FROM substrate_app"
      );
      await clearReleases();
    }
  });

  it("records a release and its superseded commits only after migrations and grants succeed", async () => {
    await applyMigrations({
      databaseUrl: ownerUrl,
      commit: SECOND,
      supersededCommits: [FIRST, SECOND],
    });
    assert.deepEqual(await releases(), [
      { commit_sha: FIRST, status: "superseded" },
      { commit_sha: SECOND, status: "released" },
    ]);
  });

  it("records nothing for a dry run, a run with no commit, a failed migration or a failed grants script", async () => {
    await clearReleases();
    await applyMigrations({
      databaseUrl: ownerUrl,
      dry: true,
      commit: FIRST,
      supersededCommits: [SECOND],
    });
    await applyMigrations({ databaseUrl: ownerUrl });

    const migrations = await mkdtemp(join(tmpdir(), "schema-release-migrations-"));
    const brokenGrants = join(migrations, "broken-grants.sql");
    try {
      for (const name of await readdir("migrations"))
        await cp(join("migrations", name), join(migrations, name));
      await writeFile(join(migrations, "9999_fails.sql"), "SELECT 1 / 0;\n");
      await assert.rejects(
        applyMigrations({
          databaseUrl: ownerUrl,
          migrationsDir: migrations,
          commit: FIRST,
          supersededCommits: [SECOND],
        }),
        /9999_fails/
      );
      await rm(join(migrations, "9999_fails.sql"));

      await writeFile(brokenGrants, "SELECT 1 / 0;\n");
      await assert.rejects(
        applyMigrations({
          databaseUrl: ownerUrl,
          grantsFile: brokenGrants,
          commit: FIRST,
          supersededCommits: [SECOND],
        }),
        /grants failed/
      );
    } finally {
      await rm(migrations, { recursive: true, force: true });
    }
    assert.deepEqual(await releases(), []);
  });

  it("keeps the status of a commit that already has a row", async () => {
    await clearReleases();
    await applyMigrations({ databaseUrl: ownerUrl, commit: FIRST });
    await applyMigrations({
      databaseUrl: ownerUrl,
      commit: SECOND,
      supersededCommits: [FIRST, THIRD],
    });
    await applyMigrations({
      databaseUrl: ownerUrl,
      commit: THIRD,
      supersededCommits: [SECOND],
    });
    assert.deepEqual(await releases(), [
      { commit_sha: FIRST, status: "released" },
      { commit_sha: SECOND, status: "released" },
      { commit_sha: THIRD, status: "superseded" },
    ]);
  });

  it("releases the pushed tip, and marks the older commit superseded, when a run that an older commit started proceeds", async () => {
    await clearReleases();
    const root = await mkdtemp(join(tmpdir(), "schema-release-remote-"));
    try {
      const origin = join(root, "origin");
      const checkout = join(root, "checkout");
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      execFileSync("git", ["init", "--quiet", "--initial-branch=main", origin]);
      git(origin, "config", "user.email", "test@example.test");
      git(origin, "config", "user.name", "test");
      const push = async (name: string) => {
        await writeFile(join(origin, name), name);
        git(origin, "add", name);
        git(origin, "commit", "--quiet", "-m", name);
        return git(origin, "rev-parse", "HEAD");
      };
      const older = await push("older");
      const newer = await push("newer");
      // The job's checkout takes the tip of main, not the commit that started the run.
      execFileSync("git", ["clone", "--quiet", "--branch", "main", origin, checkout]);
      const plan = Object.fromEntries(
        execFileSync(join(process.cwd(), "scripts/schema-release-plan.sh"), [], {
          cwd: checkout,
          encoding: "utf8",
        })
          .trim()
          .split("\n")
          .map((line) => line.split("=") as [string, string])
      );
      assert.equal(plan.apply, "true");

      await applyMigrations({
        databaseUrl: ownerUrl,
        commit: plan.tip,
        supersededCommits: plan.superseded!.split(","),
      });
      assert.deepEqual(
        await releases(),
        [
          { commit_sha: older, status: "superseded" },
          { commit_sha: newer, status: "released" },
        ].sort((a, b) => a.commit_sha.localeCompare(b.commit_sha))
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a malformed commit before it connects", async () => {
    // Nothing listens on this address, so only the check before connecting can answer.
    const unreachable = "postgresql://nobody:none@127.0.0.1:1/none";
    await assert.rejects(
      applyMigrations({ databaseUrl: unreachable, commit: "abc123" }),
      /40-character/
    );
    await assert.rejects(
      applyMigrations({
        databaseUrl: unreachable,
        commit: FIRST,
        supersededCommits: [`${SECOND}x`],
      }),
      /40-character/
    );
    await assert.rejects(
      applyMigrations({ databaseUrl: unreachable, commit: "A".repeat(40) }),
      /40-character/
    );
  });
});
