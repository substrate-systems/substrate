import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parse } from "yaml";
import { checkSchemaRelease } from "../../../../scripts/wait-for-schema-release";

// The production build's gate (scripts/wait-for-schema-release.ts), the release
// job's workflow file and its tip check. The database side runs in
// schema-release-postgres.integration.test.ts.

const COMMIT = "a".repeat(40);
const NEWER = "b".repeat(40);
type Row = { status: string | null; newestReleased: string | null };

function productionEnv(extra: Record<string, string> = {}) {
  return { VERCEL_ENV: "production", VERCEL_GIT_COMMIT_SHA: COMMIT, ...extra };
}

/** A fake clock and database: each read returns the next scripted outcome. */
function harness(outcomes: Array<Row | { code: string }>) {
  let clock = 0;
  const log: string[] = [];
  const reads: number[] = [];
  return {
    log,
    reads,
    deps: {
      read: async (): Promise<Row> => {
        reads.push(clock);
        const outcome = outcomes[Math.min(reads.length - 1, outcomes.length - 1)]!;
        if ("code" in outcome) throw Object.assign(new Error("database"), { code: outcome.code });
        return outcome;
      },
      sleep: async (ms: number) => {
        clock += ms;
      },
      now: () => clock,
      log: (line: string) => log.push(line),
    },
  };
}

describe("production build schema release gate", () => {
  beforeEach(() => {
    process.env.EXOMEM_CONTROL_PLANE_KEY = randomBytes(32).toString("base64url");
  });

  it("continues on a released commit and says when a newer release exists", async () => {
    const run = harness([{ status: "released", newestReleased: NEWER }]);
    await checkSchemaRelease(productionEnv(), run.deps);
    assert.equal(run.reads.length, 1);
    assert.ok(run.log.some((line) => line.includes(`newer schema release exists (${NEWER})`)));
  });

  it("fails at once, without waiting, when its commit is superseded", async () => {
    const run = harness([{ status: "superseded", newestReleased: NEWER }]);
    await assert.rejects(checkSchemaRelease(productionEnv(), run.deps), /superseded/);
    assert.equal(run.reads.length, 1);
  });

  it("fails after its bounded wait when no row appears", async () => {
    const run = harness([{ status: null, newestReleased: null }]);
    await assert.rejects(checkSchemaRelease(productionEnv(), run.deps), /within 15 minutes/);
    assert.ok(run.reads.length > 10);
    assert.ok(run.reads.at(-1)! <= 15 * 60 * 1000);
  });

  it("keeps waiting while the table is missing or the select is refused, then continues", async () => {
    const run = harness([
      { code: "42P01" },
      { code: "42501" },
      { status: null, newestReleased: null },
      { status: "released", newestReleased: COMMIT },
    ]);
    await checkSchemaRelease(productionEnv(), run.deps);
    assert.equal(run.reads.length, 4);
  });

  it("fails a production build that carries no commit or a malformed one", async () => {
    const run = harness([{ status: "released", newestReleased: COMMIT }]);
    await assert.rejects(
      checkSchemaRelease(productionEnv({ VERCEL_GIT_COMMIT_SHA: "" }), run.deps),
      /no commit/
    );
    await assert.rejects(
      checkSchemaRelease(productionEnv({ VERCEL_GIT_COMMIT_SHA: "abc123" }), run.deps),
      /40-character/
    );
    assert.equal(run.reads.length, 0);
  });

  it("does nothing outside production, and logs a skip under the override", async () => {
    const preview = harness([]);
    await checkSchemaRelease({ VERCEL_ENV: "preview" }, preview.deps);
    assert.equal(preview.reads.length, 0);

    const skipped = harness([]);
    await checkSchemaRelease(productionEnv({ SKIP_SCHEMA_RELEASE_WAIT: "1" }), skipped.deps);
    assert.equal(skipped.reads.length, 0);
    assert.ok(skipped.log.some((line) => line.includes("SKIP_SCHEMA_RELEASE_WAIT")));
  });

  it("still refuses a production build without the control-plane key", async () => {
    delete process.env.EXOMEM_CONTROL_PLANE_KEY;
    const run = harness([{ status: "released", newestReleased: COMMIT }]);
    await assert.rejects(checkSchemaRelease(productionEnv(), run.deps), /EXOMEM_CONTROL_PLANE_KEY/);
    await assert.rejects(
      checkSchemaRelease(productionEnv({ SKIP_SCHEMA_RELEASE_WAIT: "1" }), run.deps),
      /EXOMEM_CONTROL_PLANE_KEY/
    );
  });
});

const WORKFLOWS = resolve(process.cwd(), ".github/workflows");
const RELEASE_WORKFLOW = "migrate-database.yml";
const SHA_PINNED_ACTION = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;

type Step = { uses?: string; run?: string; env?: Record<string, string> };
type Workflow = {
  on: Record<string, unknown>;
  jobs: Record<string, { environment?: string | { name: string }; steps: Step[] }>;
};

function readWorkflow(name: string): Workflow {
  return parse(readFileSync(join(WORKFLOWS, name), "utf8")) as Workflow;
}

describe("schema release workflow", () => {
  const release = readWorkflow(RELEASE_WORKFLOW);
  const environmentOf = (job: Workflow["jobs"][string]) =>
    typeof job.environment === "string" ? job.environment : job.environment?.name;
  const environment = environmentOf(Object.values(release.jobs)[0]!)!;

  it("names the protected environment in no other workflow, and starts on no other event", () => {
    assert.ok(environment, "the release job names its environment");
    for (const name of readdirSync(WORKFLOWS).filter((file) => /\.ya?ml$/.test(file))) {
      if (name === RELEASE_WORKFLOW) continue;
      assert.ok(
        !readFileSync(join(WORKFLOWS, name), "utf8").includes(environment),
        `${name} names the protected environment ${environment}`
      );
    }
    assert.deepEqual(Object.keys(release.on).sort(), ["push", "workflow_dispatch"]);
    assert.deepEqual((release.on.push as { branches: string[] }).branches, ["main"]);
  });

  it("keeps the credential to one step, installs without scripts and pins every action", () => {
    const steps = Object.values(release.jobs).flatMap((job) => job.steps);
    const withSecret = steps.filter((step) => JSON.stringify(step.env ?? {}).includes("secrets."));
    assert.equal(withSecret.length, 1);
    assert.match(withSecret[0]!.run ?? "", /scripts\/migrate\.ts/);
    assert.ok(steps.some((step) => step.run === "npm ci --ignore-scripts"));
    assert.ok(
      !steps.some(
        (step) =>
          /\bnpm (ci|install)\b/.test(step.run ?? "") &&
          !(step.run ?? "").includes("--ignore-scripts")
      )
    );
    for (const step of steps.filter((candidate) => candidate.uses)) {
      assert.match(step.uses!, SHA_PINNED_ACTION);
    }
  });
});

describe("schema release tip check", () => {
  let directory: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const plan = (cwd: string, commit: string) =>
    Object.fromEntries(
      execFileSync(join(process.cwd(), "scripts/schema-release-plan.sh"), [commit], {
        cwd,
        encoding: "utf8",
      })
        .trim()
        .split("\n")
        .map((line) => line.split("=") as [string, string])
    );

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "schema-release-plan-"));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("passes at the tip with the older commits, and stops one commit behind it", () => {
    const origin = join(directory, "origin");
    const clone = join(directory, "clone");
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", origin]);
    git(origin, "config", "user.email", "test@example.test");
    git(origin, "config", "user.name", "test");
    const commits: string[] = [];
    for (const name of ["one", "two", "three"]) {
      writeFileSync(join(origin, name), name);
      git(origin, "add", name);
      git(origin, "commit", "--quiet", "-m", name);
      commits.push(git(origin, "rev-parse", "HEAD"));
    }
    execFileSync("git", ["clone", "--quiet", origin, clone]);

    const atTip = plan(clone, commits[2]!);
    assert.equal(atTip.tip, "true");
    assert.deepEqual(atTip.superseded!.split(","), [commits[1], commits[0]]);

    const behind = plan(clone, commits[1]!);
    assert.equal(behind.tip, "false");
    assert.equal(behind.superseded, commits[1]);
  });
});
