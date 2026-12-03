import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { Pool } from "pg";
import { POST } from "@/app/api/exomem/backup-growth/[token]/route";
import { closePgSqlPool } from "@/lib/db/pg-sql";
import { applyMigrations } from "../../../../scripts/migrate";
import { KEY_WATCHER_JOB } from "../alert-receiver";
import { pruneExpiredBackupGrowthBatches } from "../backup-growth-receiver";
import { __closeExomemTransactionPoolForTests } from "../db";
import { EXOMEM_RATE_LIMITS, hashRateLimitKey } from "../rate-limit";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

const databaseUrl = process.env.EXOMEM_TEST_DATABASE_URL;
const token = "growth-test-capability";
const schedulerToken = "scheduler-test-capability";
const firstCell = "2".repeat(16);
const secondCell = "a".repeat(16);
let pool: Pool;
let schema: string;

function post(runId: string, action: Record<string, unknown>, capability = token) {
  const url = `http://localhost/api/exomem/backup-growth/${capability}`;
  return POST(
    new NextRequest(url, {
      method: "POST",
      body: JSON.stringify({ schema_version: 1, run_id: runId, ...action }),
    }),
    { params: Promise.resolve({ token: capability }) }
  );
}

function measurement(cell_id: string, retained_bytes = "101") {
  return { cell_id, retained_bytes, ceiling_bytes: "100" };
}

describe("Backup growth PostgreSQL receiver", { skip: !databaseUrl }, () => {
  before(async () => {
    schema = `backup_growth_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(databaseUrl!);
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.end();
    const scoped = new URL(databaseUrl!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    pool = new Pool({ connectionString: scoped.toString() });
    process.env.DATABASE_URL = scoped.toString();
    process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 1).toString("base64url");
    process.env.EXOMEM_KEY_WATCHER_ALERT_TOKEN_SHA256 = createHash("sha256")
      .update(token)
      .digest("hex");
    process.env.EXOMEM_HOSTED_ALERT_TOKEN_SHA256 = createHash("sha256")
      .update(schedulerToken)
      .digest("hex");
  });

  after(async () => {
    await __closeExomemTransactionPoolForTests();
    await closePgSqlPool();
    await pool?.end();
    if (schema) {
      const admin = new Pool({ connectionString: databaseUrl });
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE exomem_cloud_backup_growth_runs, exomem_cloud_backup_growth_window,
                            exomem_cloud_backup_growth_batches, exomem_cloud_backup_growth_state,
                            exomem_cloud_backup_growth_crossings,
                            exomem_hosted_alert_transitions, exomem_rate_limit_buckets`);
    await pool.query("INSERT INTO exomem_cloud_backup_growth_window DEFAULT VALUES");
  });

  it("checks the key-watcher capability before reading a body and bounds valid bodies", async () => {
    const oversizedBody = "x".repeat(256 * 1024 + 1);
    async function send(capability: string) {
      return POST(
        new NextRequest("http://localhost/api/exomem/backup-growth/token", {
          method: "POST",
          body: oversizedBody,
          headers: { "content-length": String(oversizedBody.length) },
        }),
        { params: Promise.resolve({ token: capability }) }
      );
    }
    assert.equal((await send(schedulerToken)).status, 404);
    assert.equal((await send(token)).status, 413);
    assert.equal((await post(randomUUID(), { action: "open", extra: true })).status, 400);
  });

  it("refuses contending reports before they fill the shared pool and admits a retry", async () => {
    const holder = await pool.connect();
    const run = randomUUID();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT singleton FROM exomem_cloud_backup_growth_window FOR UPDATE");
      const responses = await Promise.all(
        Array.from({ length: 8 }, () => post(run, { action: "open" }))
      );
      for (const response of responses) {
        assert.equal(response.status, 503);
        const { error } = await response.json();
        assert.deepEqual([error.code, error.retryable, error.retryAfterMs], [
          "CAPACITY_UNAVAILABLE", true, 1000,
        ]);
      }
      const { rows } = await pool.query("SELECT admitted_count FROM exomem_rate_limit_buckets");
      assert.deepEqual(rows, [{ admitted_count: 1 }]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    assert.equal((await post(run, { action: "open" })).status, 200);
  });

  it("honors the shared publisher rate limit without opening a growth window", async () => {
    const rule = EXOMEM_RATE_LIMITS.backupGrowthReports;
    const key = hashRateLimitKey(rule, KEY_WATCHER_JOB);
    await pool.query(
      `INSERT INTO exomem_rate_limit_buckets
        (scope, key_digest, window_started_at, admitted_count, updated_at)
       VALUES ($1, $2, now(), $3, now())`,
      [rule.scope, key, rule.limit]
    );
    const blocked = await post(randomUUID(), { action: "open" });
    assert.equal(blocked.status, 429);
    const { error } = await blocked.json();
    assert.deepEqual([error.code, error.retryAfterMs], ["RATE_LIMITED", rule.windowSeconds * 1000]);
    const { rows } = await pool.query("SELECT run_id FROM exomem_cloud_backup_growth_window");
    assert.deepEqual(rows, [{ run_id: null }]);
  });

  it("fences an expired run, rejects incomplete and conflicting staging, and replays its accepted receipt", async () => {
    const expired = randomUUID();
    const run = randomUUID();
    const successor = randomUUID();
    assert.equal((await post(expired, { action: "active", after: null })).status, 409);
    assert.deepEqual(await (await post(expired, { action: "open" })).json(), {
      success: true,
      resume_after: null,
      prior_gaps: false,
    });
    assert.equal((await post(run, { action: "open" })).status, 409);
    const firstBatch = { action: "batch", ordinal: 1, observations: [measurement(firstCell)] };
    assert.equal((await post(expired, firstBatch)).status, 200);
    await pool.query(`UPDATE exomem_cloud_backup_growth_window
                      SET opened_at = clock_timestamp() - interval '16 minutes'`);
    assert.equal((await post(expired, firstBatch)).status, 409);
    await pruneExpiredBackupGrowthBatches();
    assert.deepEqual(
      (await pool.query("SELECT ordinal FROM exomem_cloud_backup_growth_batches")).rows,
      []
    );
    assert.equal((await post(run, { action: "open" })).status, 200);
    assert.equal((await post(expired, { action: "open" })).status, 409);
    assert.equal((await post(expired, { action: "active", after: null })).status, 409);
    assert.deepEqual(await (await post(run, { action: "open" })).json(), {
      success: true,
      resume_after: null,
      prior_gaps: false,
    });
    const accept = {
      action: "accept",
      batch_count: 2,
      complete: false,
      has_gaps: false,
      resume_after: firstCell,
      observed_through: new Date().toISOString(),
    };
    assert.equal((await post(run, accept)).status, 409);
    const secondBatch = { action: "batch", ordinal: 2, observations: [measurement(secondCell)] };
    assert.equal(
      (
        await post(run, {
          ...firstBatch,
          observations: [measurement(firstCell, "9223372036854775808")],
        })
      ).status,
      400
    );
    assert.equal(
      (
        await post(run, {
          ...firstBatch,
          observations: [measurement(firstCell), measurement(firstCell)],
        })
      ).status,
      409
    );
    assert.equal((await post(run, firstBatch)).status, 200);
    assert.equal((await post(run, firstBatch)).status, 200);
    assert.equal((await post(run, { ...secondBatch, ordinal: 1 })).status, 409);
    assert.equal((await post(run, { ...firstBatch, ordinal: 2 })).status, 409);
    assert.equal((await post(run, secondBatch)).status, 200);
    await pruneExpiredBackupGrowthBatches();
    assert.equal((await post(run, { ...accept, batch_count: 1 })).status, 409);
    assert.equal(
      (await post(run, { ...accept, observed_through: "2000-01-01T00:00:00Z" })).status,
      400
    );
    assert.deepEqual(await (await post(run, { action: "active", after: null })).json(), {
      success: true,
      cells: [],
      next_after: null,
    });
    const receipt = { success: true, crossed_count: 2 };
    assert.deepEqual(await (await post(run, accept)).json(), receipt);
    assert.deepEqual(await (await post(run, accept)).json(), receipt);
    assert.equal((await post(run, { ...accept, complete: true })).status, 409);
    assert.deepEqual(await (await post(successor, { action: "open" })).json(), {
      success: true,
      resume_after: firstCell,
      prior_gaps: false,
    });
    assert.deepEqual(await (await post(run, accept)).json(), receipt);
    assert.equal((await post(expired, { ...accept, batch_count: 0 })).status, 409);
    assert.deepEqual(await (await post(successor, { action: "active", after: null })).json(), {
      success: true,
      cells: [firstCell, secondCell],
      next_after: null,
    });
    assert.deepEqual(await (await post(successor, { action: "active", after: firstCell })).json(), {
      success: true,
      cells: [secondCell],
      next_after: null,
    });
    assert.equal(
      (await post(successor, { ...firstBatch, observations: [measurement(firstCell, "100")] }))
        .status,
      200
    );
    assert.deepEqual(
      await (
        await post(successor, {
          ...accept,
          complete: true,
          batch_count: 1,
          resume_after: null,
          observed_through: new Date().toISOString(),
        })
      ).json(),
      { success: true, crossed_count: 0 }
    );
    assert.deepEqual(
      (
        await pool.query(
          "SELECT cell_id, active FROM exomem_cloud_backup_growth_state ORDER BY cell_id"
        )
      ).rows,
      [
        { cell_id: firstCell, active: false },
        { cell_id: secondCell, active: true },
      ]
    );
    assert.deepEqual(
      (
        await pool.query(
          `SELECT cell_id, retained_bytes, ceiling_bytes FROM exomem_cloud_backup_growth_crossings
         WHERE run_id = $1 ORDER BY cell_id`,
          [run]
        )
      ).rows,
      [
        { cell_id: firstCell, retained_bytes: "101", ceiling_bytes: "100" },
        { cell_id: secondCell, retained_bytes: "101", ceiling_bytes: "100" },
      ]
    );
    const { rows } = await pool.query(
      "SELECT job, alert, notification_state FROM exomem_hosted_alert_transitions"
    );
    assert.deepEqual(rows, [
      { job: "b2-key-watcher", alert: `BACKUP_GROWTH:${run}:2`, notification_state: "pending" },
    ]);
  });

  it("preserves an earlier coverage gap at the wrap without enqueueing an alert", async () => {
    const run = randomUUID();
    const next = randomUUID();
    assert.equal((await post(run, { action: "open" })).status, 200);
    assert.deepEqual(
      await (
        await post(run, {
          action: "accept",
          batch_count: 0,
          complete: false,
          has_gaps: true,
          resume_after: firstCell,
          observed_through: new Date().toISOString(),
        })
      ).json(),
      { success: true, crossed_count: 0 }
    );
    assert.deepEqual(await (await post(next, { action: "open" })).json(), {
      success: true,
      resume_after: firstCell,
      prior_gaps: true,
    });
    const wrap = {
      action: "accept",
      batch_count: 0,
      resume_after: null,
      observed_through: new Date().toISOString(),
    };
    assert.equal((await post(next, { ...wrap, complete: true, has_gaps: false })).status, 409);
    assert.equal((await post(next, { ...wrap, complete: false, has_gaps: true })).status, 200);
    assert.deepEqual(await (await post(randomUUID(), { action: "open" })).json(), {
      success: true,
      resume_after: null,
      prior_gaps: false,
    });
    assert.deepEqual(
      (await pool.query("SELECT transition_id FROM exomem_hosted_alert_transitions")).rows,
      []
    );
  });

  it("accepts and pages the maximum-size report within the ten-second request budget", async (t) => {
    const run = randomUUID();
    assert.equal((await post(run, { action: "open" })).status, 200);
    const alphabet = "234567abcdefghijklmnopqrstuvwxyz";
    const cells = Array.from({ length: 20_000 }, (_, index) => {
      const suffix = [10, 5, 0].map((shift) => alphabet[(index >> shift) & 31]).join("");
      return `b${"2".repeat(12)}${suffix}`;
    });
    await pool.query(
      `INSERT INTO exomem_cloud_backup_growth_state
                        (cell_id, retained_bytes, ceiling_bytes, observed_from, observed_through, active)
                      SELECT cell_id, 101, 100, now(), now(), true FROM unnest($1::text[]) AS cell_id`,
      [cells.slice(0, 10_000)]
    );
    for (let ordinal = 1; ordinal <= 20; ordinal++) {
      const observations = cells
        .slice((ordinal - 1) * 1000, ordinal * 1000)
        .map((cellId) => measurement(cellId, "9223372036854775807"));
      assert.equal((await post(run, { action: "batch", ordinal, observations })).status, 200);
    }
    const started = performance.now();
    const response = await post(run, {
      action: "accept",
      batch_count: 20,
      complete: true,
      has_gaps: false,
      resume_after: null,
      observed_through: new Date().toISOString(),
    });
    const elapsed = performance.now() - started;
    t.diagnostic(`20,000-cell acceptance took ${elapsed.toFixed(1)} ms`);
    assert.ok(elapsed < 10_000);
    assert.deepEqual(await response.json(), { success: true, crossed_count: 10_000 });
    const { rows } = await pool.query(
      "SELECT count(*)::int AS count FROM exomem_hosted_alert_transitions"
    );
    assert.deepEqual(rows, [{ count: 1 }]);
    const next = randomUUID();
    assert.deepEqual(await (await post(next, { action: "open" })).json(), {
      success: true,
      resume_after: null,
      prior_gaps: false,
    });
    assert.deepEqual(await (await post(next, { action: "active", after: null })).json(), {
      success: true,
      cells: cells.slice(0, 1000),
      next_after: cells[999],
    });
    assert.deepEqual(await (await post(next, { action: "active", after: cells[19_998] })).json(), {
      success: true,
      cells: [cells[19_999]],
      next_after: null,
    });
  });
});
