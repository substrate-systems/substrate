import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import type { SignInResetCancelReason } from "../sign-in-reset";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// Migration 0116's guarantees against real PostgreSQL: at most one waiting reset per tenant, the
// cancel triggers turn a factor or code proof on any session path into a cancellation, and the
// schema CHECKs keep a reset's own state machine honest. Each rule gets a case that fails without
// it.
const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const USER = "55555555-5555-4555-8555-555555555555";
const TENANT = "66666666-6666-4666-8666-666666666666";

describe("sign-in reset against real PostgreSQL", { skip: !DATABASE_URL }, () => {
  let pool: Pool;

  before(async () => {
    const schema = `sign_in_reset_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(DATABASE_URL!);
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(DATABASE_URL!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString(), max: 6 });
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE TABLE exomem_users, users CASCADE");
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'reset-owner@example.com')", [USER]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
  });

  after(async () => {
    await pool.end();
  });

  function insertReset(
    client: Pool | PoolClient,
    options: { requestedAgo?: string; state?: "waiting" | "cancelled" | "expired" | "finished" } = {}
  ) {
    const state = options.state ?? "waiting";
    const requestedAt = options.requestedAgo
      ? `now() - interval '${options.requestedAgo}'`
      : "now()";
    return client.query<{ id: string }>(
      `INSERT INTO exomem_sign_in_resets (
         tenant_id, state, requested_at, due_at, closes_at, ended_at, cancel_reason
       ) VALUES (
         $1, $2, ${requestedAt},
         ${requestedAt} + interval '168 hours',
         ${requestedAt} + interval '336 hours',
         ${state === "waiting" ? "NULL" : `${requestedAt} + interval '1 hour'`},
         ${state === "cancelled" ? "'factor_check'" : "NULL"}
       ) RETURNING id`,
      [TENANT, state]
    );
  }

  function waitingReset(client: Pool | PoolClient = pool) {
    return client.query<{
      id: string;
      state: string;
      cancel_reason: string | null;
      owner_proved: boolean;
      ended_at: Date | null;
      notified_at: Date | null;
    }>("SELECT * FROM exomem_sign_in_resets WHERE tenant_id = $1 ORDER BY requested_at, id", [TENANT]);
  }

  function insertSession(
    client: Pool | PoolClient,
    authMethods: string[],
    authenticatedAt: string
  ) {
    return client.query<{ id: string }>(
      `INSERT INTO exomem_sessions (
         user_id, tenant_id, session_digest, csrf_digest, expires_at, auth_methods, authenticated_at
       ) VALUES ($1, $2, $3, $4, now() + interval '1 hour', $5::text[], ${authenticatedAt})
       RETURNING id`,
      [USER, TENANT, randomBytes(32), randomBytes(32), authMethods]
    );
  }

  function insertRecoverySession(client: Pool | PoolClient, authMethods: string[]) {
    return client.query<{ id: string }>(
      `INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, expires_at, auth_methods)
       VALUES ($1, $2, $3, now() + interval '1 hour', $4::text[])
       RETURNING id`,
      [TENANT, randomBytes(32), randomBytes(32), authMethods]
    );
  }

  it("holds one waiting reset per tenant, and lets a new one start once it ends", async () => {
    await insertReset(pool);
    await assert.rejects(insertReset(pool), { code: "23505" });
    // An ended reset frees the slot.
    await insertReset(pool, { state: "cancelled" });
    await insertReset(pool, { state: "cancelled" });
    await insertReset(pool, { state: "expired" });
    await insertReset(pool, { state: "finished" });
  });

  it("enforces the timing and state CHECKs", async () => {
    // due_at is always requested_at + 168 hours.
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, due_at, closes_at)
         VALUES ($1, now() + interval '100 hours', now() + interval '268 hours')`,
        [TENANT]
      ),
      { code: "23514" }
    );
    // closes_at is always due_at + 168 hours.
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, due_at, closes_at)
         VALUES ($1, now() + interval '168 hours', now() + interval '335 hours')`,
        [TENANT]
      ),
      { code: "23514" }
    );
    // A waiting row has no ended_at; an ended row has one.
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, due_at, closes_at, ended_at)
         VALUES ($1, now() + interval '168 hours', now() + interval '336 hours', now())`,
        [TENANT]
      ),
      { code: "23514" }
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, due_at, closes_at)
         VALUES ($1, 'expired', now() + interval '168 hours', now() + interval '336 hours')`,
        [TENANT]
      ),
      { code: "23514" }
    );
    // A reason belongs to cancelled alone: a cancelled row needs one, another state takes none.
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, due_at, closes_at, ended_at, cancel_reason)
         VALUES ($1, 'expired', now() + interval '168 hours', now() + interval '336 hours', now(), 'factor_check')`,
        [TENANT]
      ),
      { code: "23514" }
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, due_at, closes_at, ended_at)
         VALUES ($1, 'cancelled', now() + interval '168 hours', now() + interval '336 hours', now())`,
        [TENANT]
      ),
      { code: "23514" }
    );
    // owner_proved is generated: inserting it by hand is refused outright.
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, due_at, closes_at, ended_at, cancel_reason, owner_proved)
         VALUES ($1, 'cancelled', now() + interval '168 hours', now() + interval '336 hours', now(), 'factor_check', false)`,
        [TENANT]
      ),
      { code: "428C9" }
    );
    // The closed sets themselves.
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, due_at, closes_at, ended_at, cancel_reason)
         VALUES ($1, 'cancelled', now() + interval '168 hours', now() + interval '336 hours', now(), 'guessed')`,
        [TENANT]
      ),
      { code: "23514" }
    );
  });

  it("derives owner_proved from the reason: the proofs count, a lock does not", async () => {
    // The generated column's copy of the reason set meets the TypeScript union here: the object
    // fails to compile if the union gains a reason this test does not cover, and the column's
    // CHECK, read back from the schema, must name the same set.
    const allReasons = {
      factor_sign_in: true,
      factor_check: true,
      recovery: true,
      code_key: true,
      app_code: true,
      lock: false,
    } satisfies Record<SignInResetCancelReason, boolean>;
    const { rows: checkDef } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'exomem_sign_in_resets'::regclass AND conname = 'exomem_sign_in_resets_cancel_reason_check'`
    );
    const declared = [...checkDef[0]!.def.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
    assert.deepEqual(
      [...declared].sort(),
      Object.keys(allReasons).sort(),
      "the CHECK's reasons are the union's reasons"
    );
    await insertReset(pool, { state: "cancelled" }); // reason 'factor_check' in the helper
    for (const [reason, expected] of Object.entries(allReasons)) {
      await pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, requested_at, due_at, closes_at, ended_at, cancel_reason)
         VALUES ($1, 'cancelled', now() - interval '2 hours', now() - interval '2 hours' + interval '168 hours',
                 now() - interval '2 hours' + interval '336 hours', now() - interval '2 hours', $2)`,
        [TENANT, reason]
      );
      const { rows } = await pool.query<{ owner_proved: boolean }>(
        "SELECT owner_proved FROM exomem_sign_in_resets WHERE cancel_reason = $1 AND tenant_id = $2 ORDER BY requested_at DESC",
        [reason, TENANT]
      );
      assert.equal(rows[0]!.owner_proved, expected, `reason ${reason}`);
    }
  });

  it("accepts a passkey revoked by the reset's finish and the six reset email kinds", async () => {
    await pool.query(
      `INSERT INTO exomem_passkeys (
         tenant_id, credential_id, public_key, algorithm, aaguid,
         backup_eligible, backup_state, user_verified, name, revoked_at, revoked_cause
       ) VALUES ($1, $2, $3, -7, $4, true, true, true, 'Laptop', now(), 'reset')`,
      [TENANT, randomBytes(16), randomBytes(77), randomUUID()]
    );
    for (const kind of [
      "sign_in_reset_started",
      "sign_in_reset_reminder",
      "sign_in_reset_due",
      "sign_in_reset_cancelled",
      "sign_in_reset_expired",
      "sign_in_reset_finished",
    ]) {
      await pool.query(
        `INSERT INTO exomem_email_outbox (kind, dedupe_key, state, sent_at)
         VALUES ($1, $2, 'sent', now())`,
        [kind, `test-${kind}`]
      );
    }
  });

  it("cancels a waiting reset when a factor session signs in after the start", async () => {
    await insertReset(pool, { requestedAgo: "1 hour" });
    // The owner signs in with the passkey on another browser.
    await insertSession(pool, ["email_code", "passkey"], "now()");
    const reset = (await waitingReset()).rows[0]!;
    assert.equal(reset.state, "cancelled");
    assert.equal(reset.cancel_reason, "factor_sign_in");
    assert.equal(reset.owner_proved, true);
    assert.ok(reset.ended_at);
    assert.equal(reset.notified_at, null);
  });

  it("cancels on a sign-in whose transaction opened before a concurrent start committed", async () => {
    // The sign-in's transaction began first, so its authenticated_at — its own now() — reads
    // earlier than the reset's requested_at; a fresh sign-in cancels anyway, where a rotated
    // session carrying an older authenticated_at would not.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await insertReset(pool);
      await insertSession(client, ["email_code", "passkey"], "now()");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const reset = (await waitingReset()).rows[0]!;
    assert.equal(reset.state, "cancelled");
    assert.equal(reset.cancel_reason, "factor_sign_in");
  });

  it("cancels on totp and code_key session methods too, but not on the emailed code alone or a rotated session", async () => {
    await insertReset(pool, { requestedAgo: "1 hour" });
    // The emailed code alone does not cancel.
    await insertSession(pool, ["email_code"], "now()");
    assert.equal((await waitingReset()).rows[0]!.state, "waiting");
    // Session rotation keeps the original authenticated_at, before the start: no cancel.
    await insertSession(pool, ["email_code", "passkey"], "now() - interval '2 hours'");
    assert.equal((await waitingReset()).rows[0]!.state, "waiting");
    // The app as the factor cancels.
    await insertSession(pool, ["email_code", "totp"], "now()");
    assert.equal((await waitingReset()).rows[0]!.state, "cancelled");
    assert.equal((await waitingReset()).rows[0]!.cancel_reason, "factor_sign_in");
  });

  it("cancels a waiting reset when a live session records a factor check after the start", async () => {
    await insertReset(pool, { requestedAgo: "1 hour" });
    const session = await insertSession(pool, ["email_code"], "now() - interval '2 hours'");
    assert.equal((await waitingReset()).rows[0]!.state, "waiting");
    // An unrelated update fires nothing.
    await pool.query("UPDATE exomem_sessions SET factor_check_misses = 3 WHERE id = $1", [
      session.rows[0]!.id,
    ]);
    assert.equal((await waitingReset()).rows[0]!.state, "waiting");
    // A factor check stamped before the start does not cancel.
    await pool.query(
      "UPDATE exomem_sessions SET factor_checked_at = now() - interval '90 minutes' WHERE id = $1",
      [session.rows[0]!.id]
    );
    assert.equal((await waitingReset()).rows[0]!.state, "waiting");
    // A fresh factor check cancels.
    await pool.query("UPDATE exomem_sessions SET factor_checked_at = now() WHERE id = $1", [
      session.rows[0]!.id,
    ]);
    const reset = (await waitingReset()).rows[0]!;
    assert.equal(reset.state, "cancelled");
    assert.equal(reset.cancel_reason, "factor_check");
    assert.equal(reset.owner_proved, true);
  });

  it("cancels a waiting reset on a recovery session's code key, at insert and at the auth_methods update", async () => {
    await insertReset(pool, { requestedAgo: "1 hour" });
    // A recovery session without the code key does not cancel.
    const recovery = await insertRecoverySession(pool, []);
    assert.equal((await waitingReset()).rows[0]!.state, "waiting");
    // An auth_methods update that adds no code key leaves it waiting.
    await pool.query(
      "UPDATE exomem_recovery_sessions SET auth_methods = '{email_code}' WHERE id = $1",
      [recovery.rows[0]!.id]
    );
    assert.equal((await waitingReset()).rows[0]!.state, "waiting");
    // Adding the code key cancels.
    await pool.query(
      "UPDATE exomem_recovery_sessions SET auth_methods = '{email_code,code_key}' WHERE id = $1",
      [recovery.rows[0]!.id]
    );
    const reset = (await waitingReset()).rows[0]!;
    assert.equal(reset.state, "cancelled");
    assert.equal(reset.cancel_reason, "recovery");
    assert.equal(reset.owner_proved, true);

    // A recovery session inserted already holding the proof cancels a fresh waiting reset.
    await insertReset(pool, { requestedAgo: "1 hour" });
    await insertRecoverySession(pool, ["code_key"]);
    assert.equal((await waitingReset()).rows[1]!.state, "cancelled");
    assert.equal((await waitingReset()).rows[1]!.cancel_reason, "recovery");
  });

  /** Resolves once a statement that starts with `prefix` waits on a lock, asked from the pool. */
  async function waitUntilBlocked(prefix: string): Promise<void> {
    for (let waited = 0; ; waited += 1) {
      const { rows } = await pool.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
        [`${prefix}%`]
      );
      if (rows[0]!.n > 0) return;
      assert.ok(waited < 200, `${prefix} waits on a lock`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  // The real-path race lives in the flows suite: a passkey sign-in that waited on a finish's
  // tenant lock is refused because the locked lookup rechecks revocation (decision 6).

  it("sets the tenant's sign-in-reset block on an owner-proved cancel and not on a lock", async () => {
    await insertReset(pool, { requestedAgo: "1 hour" });
    await insertSession(pool, ["email_code", "passkey"], "now()");
    const { rows } = await pool.query<{ blocked: Date | null }>(
      "SELECT sign_in_reset_blocked_at AS blocked FROM exomem_tenants WHERE id = $1",
      [TENANT]
    );
    assert.ok(rows[0]!.blocked, "the owner-proved cancel blocks new starts");

    // A lock-pressed cancel is not owner-proved: it must not set the block.
    await pool.query("UPDATE exomem_tenants SET sign_in_reset_blocked_at = NULL WHERE id = $1", [TENANT]);
    await pool.query(
      `INSERT INTO exomem_sign_in_resets
         (tenant_id, state, requested_at, due_at, closes_at, ended_at, cancel_reason)
       VALUES ($1, 'cancelled', now(), now() + interval '168 hours', now() + interval '336 hours', now(), 'lock')`,
      [TENANT]
    );
    const again = await pool.query<{ blocked: Date | null }>(
      "SELECT sign_in_reset_blocked_at AS blocked FROM exomem_tenants WHERE id = $1",
      [TENANT]
    );
    assert.equal(again.rows[0]!.blocked, null, "a lock cancel sets no block");
  });

  it("rejects the dropped home_mailbox reason", async () => {
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, requested_at, due_at, closes_at, ended_at, cancel_reason)
         VALUES ($1, 'cancelled', now(), now() + interval '168 hours', now() + interval '336 hours', now(), 'home_mailbox')`,
        [TENANT]
      ),
      { code: "23514" }
    );
  });

  it("cancels a waiting reset when the session insert held the tenant lock first", async () => {
    await insertReset(pool, { requestedAgo: "1 hour" });
    const signIn = await pool.connect();
    try {
      await signIn.query("BEGIN");
      await insertSession(signIn, ["email_code", "passkey"], "now()");
      // The finish now waits on the tenant FOR UPDATE the sign-in's trigger holds FOR SHARE.
      const finish = await pool.connect();
      try {
        await finish.query("BEGIN");
        const locked = finish.query(
          "SELECT 1 FROM exomem_tenants WHERE id = $1 FOR UPDATE",
          [TENANT]
        );
        await waitUntilBlocked("SELECT 1 FROM exomem_tenants");
        await signIn.query("COMMIT");
        await locked;
        await finish.query(
          `UPDATE exomem_sign_in_resets
           SET state = 'finished', ended_at = now() WHERE tenant_id = $1 AND state = 'waiting'`,
          [TENANT]
        );
        await finish.query("COMMIT");
      } finally {
        await finish.query("ROLLBACK").catch(() => {});
        finish.release();
      }
      const reset = (await waitingReset()).rows[0]!;
      assert.equal(reset.state, "cancelled");
      assert.equal(reset.cancel_reason, "factor_sign_in");
    } finally {
      await signIn.query("ROLLBACK").catch(() => {});
      signIn.release();
    }
  });

  it("commits exactly one outcome when a finish and a factor check meet without the tenant lock", async () => {
    // Design decision 3: a factor check on a path that skipped the application's tenant lock
    // can meet a finish in opposite order. The check holds the session row and its trigger
    // wants the reset row; the finish holds the reset row and wants the session rows. Postgres
    // must detect the deadlock and abort one: never a half-done reset.
    await insertReset(pool, { requestedAgo: "170 hours" });
    const session = await insertSession(pool, ["email_code"], "now() - interval '200 hours'");
    const finish = await pool.connect();
    const check = await pool.connect();
    try {
      await finish.query("BEGIN");
      await finish.query("SELECT 1 FROM exomem_tenants WHERE id = $1 FOR UPDATE", [TENANT]);
      await finish.query(
        `UPDATE exomem_sign_in_resets
         SET state = 'finished', ended_at = now() WHERE tenant_id = $1 AND state = 'waiting'`,
        [TENANT]
      );
      await check.query("BEGIN");
      // The check's statement finishes, then its AFTER trigger blocks on the reset row.
      const factorCheck = check
        .query("UPDATE exomem_sessions SET factor_checked_at = now() WHERE id = $1", [
          session.rows[0]!.id,
        ])
        .then(
          () => "committed" as const,
          (error) => error as { code?: string }
        );
      await waitUntilBlocked("UPDATE exomem_sessions SET factor_checked_at");
      // The finish now wants the session row the check holds: deadlock.
      const endSessions = finish
        .query(
          "UPDATE exomem_sessions SET revoked_at = now() WHERE tenant_id = $1 AND revoked_at IS NULL",
          [TENANT]
        )
        .then(
          () => "committed" as const,
          (error) => error as { code?: string }
        );
      const [checkResult, endResult] = await Promise.all([factorCheck, endSessions]);
      const loser = [checkResult, endResult].find((result) => result !== "committed");
      assert.ok(loser && typeof loser === "object" && loser.code === "40P01", "deadlock kills one side");
      const checkWon = checkResult === "committed";
      if (checkWon) {
        await check.query("COMMIT");
        await finish.query("ROLLBACK");
        const reset = (await waitingReset()).rows[0]!;
        assert.equal(reset.state, "cancelled");
        assert.equal(reset.cancel_reason, "factor_check");
        const { rows } = await pool.query(
          "SELECT count(*)::int AS n FROM exomem_sessions WHERE id = $1 AND factor_checked_at IS NOT NULL",
          [session.rows[0]!.id]
        );
        assert.equal(rows[0]!.n, 1);
      } else {
        await finish.query("COMMIT");
        await check.query("ROLLBACK");
        const reset = (await waitingReset()).rows[0]!;
        assert.equal(reset.state, "finished");
        assert.equal(reset.cancel_reason, null);
      }
    } finally {
      await finish.query("ROLLBACK").catch(() => {});
      finish.release();
      await check.query("ROLLBACK").catch(() => {});
      check.release();
    }
  });
});
