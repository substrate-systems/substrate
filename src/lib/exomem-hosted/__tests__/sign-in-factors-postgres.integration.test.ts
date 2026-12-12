import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { redeemSignInCode } from "../access";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  claimMagicLinkDelivery,
  createMagicAccessToken,
  markMagicLinkDeliverySent,
  rotateExomemSessionAtomic,
  type ExomemSql,
} from "../db";
import { requestExomemEmailChange } from "../email-change";
import { generateExternalToken, signInCodeForTokenDigest, tokenDigest } from "../security";
import { pruneExpiredSignInFactorState } from "../sign-in-factor-retention";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// Migration 0112's guarantee against real PostgreSQL: an account that holds a passkey or an
// authenticator app, or is pending enrolment, gets no owner session from the emailed code alone,
// whichever path inserts the session. The trigger is the guarantee and the application's check
// the readable answer, so both are proved here.
process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 9).toString("base64url");

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const USER = "33333333-3333-4333-8333-333333333333";
const TENANT = "44444444-4444-4444-8444-444444444444";
const EMAIL = "factor-owner@example.com";

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    const text = strings.reduce(
      (query, part, index) => query + part + (index < values.length ? `$${index + 1}` : ""),
      ""
    );
    const result = await client.query(text, values);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  };
}

describe("sign-in factors against real PostgreSQL", { skip: !DATABASE_URL }, () => {
  let pool: Pool;

  async function interactiveTransaction<T>(callback: (tx: ExomemSql) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const result = await callback(taggedSql(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  before(async () => {
    const schema = `sign_in_factors_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(DATABASE_URL!);
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(DATABASE_URL!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString(), max: 6 });
    __setExomemSqlForTests(taggedSql(pool));
    __setExomemTransactionForTests(interactiveTransaction);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE TABLE exomem_users, users, exomem_sign_in_used_challenges CASCADE");
    await pool.query("TRUNCATE TABLE exomem_rate_limit_buckets");
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, EMAIL]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state)
       VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool.end();
  });

  async function addPasskey(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO exomem_passkeys (
         tenant_id, credential_id, public_key, algorithm, aaguid,
         backup_eligible, backup_state, user_verified, name
       ) VALUES ($1, $2, $3, -7, $4, true, true, true, 'Laptop')
       RETURNING id`,
      [TENANT, randomBytes(16), randomBytes(77), randomUUID()]
    );
    return rows[0]!.id;
  }

  function insertSession(client: Pool | PoolClient, authMethods: string[]) {
    return client.query<{ id: string }>(
      `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, auth_methods)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour', $5::text[])
       RETURNING id`,
      [USER, TENANT, randomBytes(32), randomBytes(32), authMethods]
    );
  }

  const refusedByTrigger = { code: "23514", constraint: "exomem_sessions_second_factor" };
  const signInUnavailable = {
    code: "SIGN_IN_UNAVAILABLE",
    message: "Sign-in for this account is unavailable for now.",
  };

  it("refuses an owner session from the emailed code alone for an account with a passkey, and allows one that names the passkey", async () => {
    await addPasskey();
    await assert.rejects(insertSession(pool, ["email_code"]), refusedByTrigger);
    await assert.rejects(insertSession(pool, []), refusedByTrigger);
    const allowed = await insertSession(pool, ["email_code", "passkey"]);
    assert.equal(allowed.rowCount, 1);
  });

  it("counts a locked authenticator app as a factor, and a revoked passkey or removed app as none", async () => {
    await pool.query(
      `INSERT INTO exomem_totp_authenticators (tenant_id, secret_envelope, locked_at, confirmed_at)
       VALUES ($1, '{"sealed":"opaque"}'::jsonb, now(), now())`,
      [TENANT]
    );
    await assert.rejects(insertSession(pool, ["email_code"]), refusedByTrigger);
    assert.equal((await insertSession(pool, ["email_code", "totp"])).rowCount, 1);

    await pool.query(
      "UPDATE exomem_totp_authenticators SET removed_at = now() WHERE tenant_id = $1",
      [TENANT]
    );
    const passkey = await addPasskey();
    await pool.query(
      "UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'owner' WHERE id = $1",
      [passkey]
    );
    assert.equal((await insertSession(pool, ["email_code"])).rowCount, 1);
  });

  it("refuses every owner session while enrolment is pending, even one that names a passkey", async () => {
    await pool.query("UPDATE exomem_tenants SET factors_pending_since = now() WHERE id = $1", [
      TENANT,
    ]);
    await assert.rejects(insertSession(pool, ["email_code"]), refusedByTrigger);
    await assert.rejects(insertSession(pool, ["passkey"]), refusedByTrigger);
  });

  it("refuses a session that names a passkey when the account's only factor is the authenticator app", async () => {
    await pool.query(
      `INSERT INTO exomem_totp_authenticators (tenant_id, secret_envelope, confirmed_at)
       VALUES ($1, '{"sealed":"opaque"}'::jsonb, now())`,
      [TENANT]
    );
    await assert.rejects(insertSession(pool, ["email_code", "passkey"]), refusedByTrigger);
    assert.equal((await insertSession(pool, ["email_code", "totp"])).rowCount, 1);
  });

  it("refuses a session that names the authenticator app when the account's only factor is a passkey", async () => {
    await addPasskey();
    await assert.rejects(insertSession(pool, ["email_code", "totp"]), refusedByTrigger);
    assert.equal((await insertSession(pool, ["email_code", "passkey"])).rowCount, 1);
  });

  it("spares a marketplace reviewer's tenant pending enrolment, and refuses it a factor", async () => {
    // The purpose is fixed at the tenant's creation, so the reviewer's tenant replaces the owner's.
    await pool.query("DELETE FROM exomem_tenants WHERE id = $1", [TENANT]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state, marketplace_reviewer_purpose, factors_pending_since)
       VALUES ($1, $2, 'active', 'running', true, now())`,
      [TENANT, USER]
    );
    assert.equal((await insertSession(pool, [])).rowCount, 1);
    const refusedFactor = { code: "23514", constraint: "exomem_sign_in_factor_not_reviewer" };
    await assert.rejects(addPasskey(), refusedFactor);
    await assert.rejects(
      pool.query(
        `INSERT INTO exomem_totp_authenticators (tenant_id, secret_envelope, confirmed_at)
         VALUES ($1, '{"sealed":"opaque"}'::jsonb, now())`,
        [TENANT]
      ),
      refusedFactor
    );
  });

  /** Resolves once a statement that starts with `prefix` waits on a lock, asked from the pool. */
  async function waitUntilBlocked(prefix: string): Promise<void> {
    for (let waited = 0; ; waited += 1) {
      const { rows } = await pool.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
        [`${prefix}%`]
      );
      if (rows[0]!.n > 0) return;
      assert.ok(waited < 200, `${prefix} waits on the tenant lock`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  // Neither race test takes the application's tenant lock: the factor trigger alone orders them.
  it("refuses a session insert that waited while a passkey was added", async () => {
    const enrolment = await pool.connect();
    try {
      await enrolment.query("BEGIN");
      await enrolment.query(
        `INSERT INTO exomem_passkeys (
           tenant_id, credential_id, public_key, algorithm, aaguid,
           backup_eligible, backup_state, user_verified, name
         ) VALUES ($1, $2, $3, -7, $4, false, false, true, 'Key')`,
        [TENANT, randomBytes(16), randomBytes(77), randomUUID()]
      );
      // Attach the expectation now: the insert can reject before COMMIT returns, and node:test
      // fails a test on a rejection that nothing handles yet.
      const refused = assert.rejects(insertSession(pool, ["email_code"]), refusedByTrigger);
      await waitUntilBlocked("INSERT INTO exomem_sessions");
      await enrolment.query("COMMIT");
      await refused;
    } finally {
      await enrolment.query("ROLLBACK").catch(() => {});
      enrolment.release();
    }
  });

  it("holds a passkey insert until an emailed-code session that started first has committed", async () => {
    const signIn = await pool.connect();
    try {
      await signIn.query("BEGIN");
      await insertSession(signIn, ["email_code"]);
      const passkey = addPasskey();
      await waitUntilBlocked("INSERT INTO exomem_passkeys");
      await signIn.query("COMMIT");
      await passkey;
      // The session is older than the passkey, so the next one needs it.
      await assert.rejects(insertSession(pool, ["email_code"]), refusedByTrigger);
    } finally {
      await signIn.query("ROLLBACK").catch(() => {});
      signIn.release();
    }
  });

  it("opens the second step for the right emailed code on an account with a passkey, and creates no session", async () => {
    const challenge = generateExternalToken();
    const linkDigest = Buffer.alloc(32, 0x5a);
    const created = await createMagicAccessToken({
      emailNormalized: EMAIL,
      tokenDigest: linkDigest,
      browserChallengeDigest: tokenDigest(challenge)!,
      startBrowserDigest: null,
      signInDeviceDigest: null,
      expiresAt: new Date(Date.now() + 15 * 60_000),
      deliverySecretCiphertext: {
        version: 1,
        algorithm: "A256GCM",
        iv: "opaque-iv",
        ciphertext: "opaque-ciphertext",
        tag: "opaque-tag",
      },
    });
    assert.ok(created);
    const leaseOwner = randomUUID();
    assert.ok(await claimMagicLinkDelivery({ leaseOwner, deliveryId: created.deliveryId }));
    assert.ok(await markMagicLinkDeliverySent({ deliveryId: created.deliveryId, leaseOwner }));
    await addPasskey();

    const outcome = await redeemSignInCode({
      code: signInCodeForTokenDigest(linkDigest),
      browserChallenge: challenge,
      network: randomUUID(),
      formNonce: "app-form-nonce",
    });
    assert.ok(outcome.ok && outcome.kind === "second_step");
    const pending = await pool.query("SELECT tenant_id, form_nonce, secret_digest FROM exomem_sign_in_pending");
    assert.deepEqual(pending.rows, [
      { tenant_id: TENANT, form_nonce: "app-form-nonce", secret_digest: tokenDigest(outcome.pendingSecret) },
    ]);
    const token = await pool.query(
      "SELECT consumed_at FROM exomem_access_tokens WHERE token_digest = $1",
      [linkDigest]
    );
    assert.notEqual(token.rows[0]!.consumed_at, null);
    const sessions = await pool.query("SELECT count(*)::int AS n FROM exomem_sessions");
    assert.equal(sessions.rows[0]!.n, 0);
  });

  it("refuses an email change for an account with a passkey until the session checks a factor", async () => {
    await addPasskey();
    const session = await insertSession(pool, ["email_code", "passkey"]);
    await assert.rejects(
      requestExomemEmailChange(
        { id: session.rows[0]!.id, tenantId: TENANT, userId: USER, reviewerCredentialId: null },
        "moved@example.com",
        { dispatchQueuedEmails: async () => {} }
      ),
      { code: "FACTOR_CHECK_REQUIRED" }
    );
    const changes = await pool.query("SELECT count(*)::int AS n FROM exomem_email_changes");
    assert.equal(changes.rows[0]!.n, 0);
  });

  it("rotates a passkey session with how it authenticated, and refuses to rotate a session from before the first factor", async () => {
    const before = await insertSession(pool, []);
    await addPasskey();
    const passkeySession = await insertSession(pool, ["email_code", "passkey"]);
    await pool.query(
      `UPDATE exomem_sessions
       SET authenticated_at = now() - interval '5 minutes', factor_checked_at = now(),
           factor_check_misses = 2, sign_in_check_used_at = now()
       WHERE id = $1`,
      [passkeySession.rows[0]!.id]
    );

    const rotated = await rotateExomemSessionAtomic({
      sessionId: passkeySession.rows[0]!.id,
      sessionDigest: randomBytes(32),
      csrfDigest: randomBytes(32),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    assert.ok(rotated);
    const pair = await pool.query(
      `SELECT authenticated_at, auth_methods, factor_checked_at, factor_check_misses, sign_in_check_used_at
       FROM exomem_sessions WHERE id = ANY($1::uuid[]) ORDER BY created_at, id`,
      [[passkeySession.rows[0]!.id, rotated.sessionId]]
    );
    assert.equal(pair.rows.length, 2);
    assert.deepEqual(pair.rows[0], pair.rows[1]);
    assert.deepEqual(pair.rows[1]!.auth_methods, ["email_code", "passkey"]);
    assert.equal(pair.rows[1]!.factor_check_misses, 2);

    await assert.rejects(
      rotateExomemSessionAtomic({
        sessionId: before.rows[0]!.id,
        sessionDigest: randomBytes(32),
        csrfDigest: randomBytes(32),
        expiresAt: new Date(Date.now() + 60 * 60_000),
      }),
      signInUnavailable
    );
    const kept = await pool.query("SELECT revoked_at FROM exomem_sessions WHERE id = $1", [
      before.rows[0]!.id,
    ]);
    assert.equal(kept.rows[0]!.revoked_at, null, "a refused rotation revokes nothing");
  });

  it("prunes expired challenges, second steps, email checks, recovery sessions and unconfirmed apps, and keeps live ones", async () => {
    const session = await insertSession(pool, []);
    // An account holds one active app row, so the live unconfirmed app belongs to a second account.
    const otherUser = randomUUID();
    const otherTenant = randomUUID();
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'other@example.com')", [otherUser]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')`,
      [otherTenant, otherUser]
    );
    for (const expired of [true, false]) {
      const window = expired
        ? ["now() - interval '2 hours'", "now() - interval '1 hour'"]
        : ["now()", "now() + interval '1 hour'"];
      await pool.query(
        `INSERT INTO exomem_sign_in_used_challenges (challenge_digest, expires_at) VALUES ($1, ${window[1]})`,
        [randomBytes(32)]
      );
      await pool.query(
        `INSERT INTO exomem_sign_in_pending (secret_digest, tenant_id, created_at, expires_at)
         VALUES ($1, $2, ${window[0]}, ${window[1]})`,
        [randomBytes(32), TENANT]
      );
      await pool.query(
        `INSERT INTO exomem_session_email_checks (session_id, code_digest, created_at, expires_at)
         VALUES ($1, $2, ${window[0]}, ${window[1]})`,
        [session.rows[0]!.id, randomBytes(32)]
      );
      await pool.query(
        `INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, created_at, expires_at)
         VALUES ($1, $2, $3, ${window[0]}, ${window[1]})`,
        [TENANT, randomBytes(32), randomBytes(32)]
      );
      await pool.query(
        `INSERT INTO exomem_totp_authenticators (tenant_id, secret_envelope, created_at, expires_at)
         VALUES ($1, '{"sealed":"opaque"}'::jsonb, ${window[0]}, ${window[1]})`,
        [expired ? TENANT : otherTenant]
      );
    }

    assert.deepEqual(await pruneExpiredSignInFactorState(), {
      usedChallenges: 1,
      pendingSignIns: 1,
      emailChecks: 1,
      recoverySessions: 1,
      unconfirmedApps: 1,
    });
    const left = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM exomem_sign_in_used_challenges WHERE expires_at > now()) AS challenges,
         (SELECT count(*)::int FROM exomem_sign_in_pending WHERE expires_at > now()) AS pending,
         (SELECT count(*)::int FROM exomem_session_email_checks WHERE expires_at > now()) AS checks,
         (SELECT count(*)::int FROM exomem_recovery_sessions WHERE expires_at > now()) AS recovery,
         (SELECT count(*)::int FROM exomem_totp_authenticators WHERE expires_at > now()) AS apps,
         (SELECT count(*)::int FROM exomem_sign_in_used_challenges) +
         (SELECT count(*)::int FROM exomem_sign_in_pending) +
         (SELECT count(*)::int FROM exomem_session_email_checks) +
         (SELECT count(*)::int FROM exomem_recovery_sessions) +
         (SELECT count(*)::int FROM exomem_totp_authenticators) AS total`
    );
    assert.deepEqual(left.rows[0], { challenges: 1, pending: 1, checks: 1, recovery: 1, apps: 1, total: 5 });
  });
});
