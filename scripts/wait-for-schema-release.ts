/**
 * Production build gate for Vercel (`vercel-build`).
 *
 * A production build runs no migration. The release job in the protected
 * environment applies the migrations and the grants script for the tip of the
 * default branch, then records a schema release for that commit in
 * `schema_releases`. This script reads that row with the web app's own role and
 * lets the build continue only once the row for the build's commit says
 * `released`:
 *
 *  - `released`: continue. When a newer release exists, the log says so.
 *  - `superseded`: fail at once. A newer commit carries the schema release.
 *  - no row, no table, or a select the role may not run yet: keep waiting up to
 *    15 minutes, then fail. The merge commit's build starts before the job has
 *    created the table or given the select right.
 *
 * Preview and development builds neither migrate nor wait. The control-plane
 * key check stays for production. `SKIP_SCHEMA_RELEASE_WAIT=1` lets the
 * operator ship one build without the wait during an incident. The previous
 * deployment keeps serving after a failed build.
 */

import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { controlPlaneKeyFromEnv } from "../src/lib/exomem-hosted/security";
import { assertCommitHash } from "./migrate";

const WAIT_MS = 15 * 60 * 1000;
const POLL_MS = 10_000;
const TAG = "[wait-for-schema-release]";

type SchemaReleaseRead = {
  /** The status of the build's own commit, or null when it has no row. */
  status: string | null;
  /** The newest released commit, or null when none exists. */
  newestReleased: string | null;
};

type Dependencies = {
  read: (commit: string) => Promise<SchemaReleaseRead>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
  waitMs?: number;
  pollMs?: number;
};

/**
 * The web app's role may lack the select right, or the table may not exist,
 * until the release job for this very commit has run. Both mean "not yet".
 */
const NOT_READABLE_YET = new Set(["42P01", "42501"]);

async function waitForSchemaRelease(commit: string, deps: Dependencies): Promise<void> {
  const { read, sleep, now, log, waitMs = WAIT_MS, pollMs = POLL_MS } = deps;
  const deadline = now() + waitMs;
  let lastReason = "no schema release row yet";
  for (;;) {
    let row: SchemaReleaseRead | null = null;
    try {
      row = await read(commit);
    } catch (error) {
      const code = String((error as { code?: unknown }).code ?? "no code");
      lastReason = NOT_READABLE_YET.has(code)
        ? `schema_releases is not readable yet (${code})`
        : `schema release read failed (${code})`;
    }
    if (row?.status === "released") {
      if (row.newestReleased !== null && row.newestReleased !== commit) {
        log(
          `${TAG} a newer schema release exists (${row.newestReleased}); this commit's schema is older`
        );
      }
      log(`${TAG} schema release for ${commit} exists`);
      return;
    }
    if (row?.status === "superseded") {
      throw new Error(`commit ${commit} is superseded: a newer commit carries the schema release`);
    }
    if (row) lastReason = "no schema release row yet";
    if (now() + pollMs > deadline) {
      throw new Error(
        `no schema release for ${commit} within ${Math.round(waitMs / 60_000)} minutes: ${lastReason}`
      );
    }
    log(`${TAG} waiting for the schema release of ${commit}: ${lastReason}`);
    await sleep(pollMs);
  }
}

async function readFromDatabase(commit: string): Promise<SchemaReleaseRead> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
    query_timeout: 10_000,
  });
  await client.connect();
  try {
    const { rows } = await client.query<{ status: string | null; newest_released: string | null }>(
      // The newest released commit is read only once the build's own release exists: a poll
      // that finds none pays one primary key lookup. The index on released rows serves the rest.
      `SELECT own.status,
         CASE WHEN own.status = 'released' THEN
           (SELECT commit_sha FROM schema_releases WHERE status = 'released'
            ORDER BY recorded_at DESC LIMIT 1)
         END AS newest_released
       FROM (SELECT $1::text AS commit_sha) AS wanted
       LEFT JOIN schema_releases AS own ON own.commit_sha = wanted.commit_sha`,
      [commit]
    );
    return { status: rows[0]?.status ?? null, newestReleased: rows[0]?.newest_released ?? null };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * The Paddle webhook seals the payment-failed email, and the start, sign-in
 * and OAuth routes seal or key their state, with EXOMEM_CONTROL_PLANE_KEY.
 * Without a valid key each of them fails on every request, and Paddle only
 * retries its webhook. Refusing the production deploy costs one blocked
 * deploy (the previous one stays live) until the operator sets the key.
 */
function assertControlPlaneKey(): void {
  try {
    controlPlaneKeyFromEnv();
  } catch {
    throw new Error("EXOMEM_CONTROL_PLANE_KEY is missing or not 32 bytes of base64url");
  }
}

export async function checkSchemaRelease(
  env: Record<string, string | undefined>,
  deps: Dependencies
): Promise<void> {
  const environment = env.VERCEL_ENV ?? "unset";
  if (environment !== "production") {
    deps.log(`${TAG} VERCEL_ENV=${environment}: skipping (production only)`);
    return;
  }
  assertControlPlaneKey();
  if (env.SKIP_SCHEMA_RELEASE_WAIT === "1") {
    deps.log(`${TAG} SKIP_SCHEMA_RELEASE_WAIT=1: skipping the schema release check`);
    return;
  }
  const commit = env.VERCEL_GIT_COMMIT_SHA;
  if (!commit) throw new Error("a production build carries no commit (VERCEL_GIT_COMMIT_SHA)");
  assertCommitHash(commit, "VERCEL_GIT_COMMIT_SHA");
  await waitForSchemaRelease(commit, deps);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkSchemaRelease(process.env, {
    read: readFromDatabase,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: (line) => console.log(line),
  }).catch((err) => {
    console.error(`${TAG} failed:`, err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
