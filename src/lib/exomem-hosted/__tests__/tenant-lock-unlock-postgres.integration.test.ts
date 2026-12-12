import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { GET as lockGet } from "../../../app/api/exomem/cloud/lock/route";
import { POST as challengePost } from "../../../app/api/exomem/cloud/lock/challenge/route";
import { POST as ceremonyKeyPost } from "../../../app/api/exomem/cloud/lock/ceremony-key/route";
import { POST as statementPost } from "../../../app/api/exomem/cloud/lock/statement/route";
import { POST as enablePost } from "../../../app/api/exomem/cloud/lock/enable/route";
import { POST as wrapsPost } from "../../../app/api/exomem/cloud/lock/wraps/route";
import { POST as removePost } from "../../../app/api/exomem/cloud/lock/wraps/remove/route";
import { POST as passkeyOptionsPost } from "../../../app/api/exomem/cloud/lock/unlock/passkey/options/route";
import { POST as passkeyPost } from "../../../app/api/exomem/cloud/lock/unlock/passkey/route";
import { POST as passwordChallengePost } from "../../../app/api/exomem/cloud/lock/unlock/password/challenge/route";
import { POST as passwordPost } from "../../../app/api/exomem/cloud/lock/unlock/password/route";
import { POST as codePost } from "../../../app/api/exomem/cloud/lock/unlock/code/route";
import { passwordCheckMessage, prfEvalInput } from "../lock-formats";
import { EXOMEM_RATE_LIMITS } from "../rate-limit";
import { digestSecret } from "../security";
import {
  issuePasswordChallenge,
  lockStatus,
  passkeyUnlockOptions,
  unlockWithPasskey,
  unlockWithPassword,
  unlockCodeWrap,
} from "../tenant-lock-unlock";
import {
  createLockTestContext,
  lockCiphertext,
  LOCK_TEST_IDS,
  totpTestCode,
  type LockTestContext,
} from "./tenant-lock-test-fixtures";
import { SoftwarePasskey } from "./software-passkey";
import { signFirstTenantLockedStatement } from "../tenant-lock";

// Unlock ceremonies, the password budget, replay resistance and route-level secrecy against real PostgreSQL.

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;

describe("tenant lock unlock against real PostgreSQL", { skip: !DATABASE_URL }, () => {
  let ctx: LockTestContext;
  const checkKeys = generateKeyPairSync("ed25519");
  const checkPublicKey = Buffer.from(
    checkKeys.publicKey.export({ format: "der", type: "spki" })
  ).subarray(-32);

  before(async () => {
    ctx = await createLockTestContext(
      DATABASE_URL!,
      `tenant_lock_unlock_${randomUUID().replaceAll("-", "")}`
    );
  });
  beforeEach(() => ctx.reset());
  after(() => ctx.close());

  async function insertPasswordWrap() {
    const inserted = await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, wrap_format_version, root_key_version, ciphertext, password_salt, argon2_memory_kib, argon2_iterations, argon2_parallelism, check_public_key)
       VALUES ($1, $2, 'password', 1, 1, $3, $4, 65536, 3, 4, $5) RETURNING wrap_id, ciphertext`,
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant, lockCiphertext(), randomBytes(16), checkPublicKey]
    );
    return inserted.rows[0] as { wrap_id: string; ciphertext: Buffer };
  }

  async function insertPasskeyWrap(passkey: SoftwarePasskey) {
    const inserted = await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, credential_id, wrap_format_version, root_key_version, ciphertext, prf_salt)
       VALUES ($1, $2, 'prf_passkey', $3, 1, 1, $4, $5) RETURNING wrap_id, ciphertext`,
      [
        LOCK_TEST_IDS.cell,
        LOCK_TEST_IDS.tenant,
        passkey.credentialId,
        lockCiphertext(),
        randomBytes(32),
      ]
    );
    return inserted.rows[0] as { wrap_id: string; ciphertext: Buffer };
  }

  function passwordSignature(challenge: string, wrong = false) {
    const message = passwordCheckMessage(
      Buffer.from(challenge, "base64url"),
      wrong ? LOCK_TEST_IDS.otherCell : LOCK_TEST_IDS.cell
    );
    return sign(null, Buffer.from(message), checkKeys.privateKey).toString("base64url");
  }

  async function wrongPasswordAttempt() {
    const issued = await issuePasswordChallenge(ctx.actor, { cellId: LOCK_TEST_IDS.cell });
    return assert.rejects(
      unlockWithPassword(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        challenge: issued.challenge,
        signature: passwordSignature(issued.challenge, true),
      }),
      { code: "FACTOR_REFUSED" }
    );
  }

  it("status names the active code keys exactly as the enable ceremony must offer them", async () => {
    const recovery = await ctx.addCodeKey("recovery", 1);
    const contact = await ctx.addCodeKey("contact", 2);
    const status = await lockStatus(ctx.actor);
    assert.deepEqual(status.activeCodeKeys, [
      { kind: recovery.kind, version: recovery.version, publicKey: recovery.publicKey },
      { kind: contact.kind, version: contact.version, publicKey: contact.publicKey },
    ]);
    assert.equal(Object.hasOwn(status.activeCodeKeys[0]!, "id"), false);
  });

  it("never serves ciphertext for a wrong password signature and spends exactly one unit", async () => {
    await ctx.insertCeremonyKey();
    await insertPasswordWrap();
    await wrongPasswordAttempt();
    const row = (
      await ctx.pool.query(
        "SELECT failures FROM exomem_tenant_lock_password_failures WHERE tenant_id = $1",
        [LOCK_TEST_IDS.tenant]
      )
    ).rows[0];
    assert.equal(row.failures, 1);
  });

  it("caps parallel wrong checks at the budget, pauses with retryAt, leaves the next challenge unconsumed and queues one notice", async () => {
    process.env.EXOMEM_TENANT_LOCK_PASSWORD_BUDGET = "3";
    try {
      await ctx.insertCeremonyKey();
      await insertPasswordWrap();
      const attempts = await Promise.all(
        Array.from({ length: 13 }, async () => {
          const issued = await issuePasswordChallenge(ctx.actor, { cellId: LOCK_TEST_IDS.cell });
          try {
            await unlockWithPassword(ctx.actor, {
              cellId: LOCK_TEST_IDS.cell,
              challenge: issued.challenge,
              signature: passwordSignature(issued.challenge, true),
            });
            return "served";
          } catch (error) {
            return (error as { code?: string }).code;
          }
        })
      );
      assert.ok(!attempts.includes("served"));
      const failure = (
        await ctx.pool.query(
          "SELECT failures, paused_until FROM exomem_tenant_lock_password_failures WHERE tenant_id = $1",
          [LOCK_TEST_IDS.tenant]
        )
      ).rows[0];
      assert.equal(failure.failures, 3);
      assert.notEqual(failure.paused_until, null);
      const notices = await ctx.pool.query(
        "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind = 'tenant_lock_notice' AND dedupe_key LIKE 'tenant_lock_notice:password_paused:%'"
      );
      assert.equal(notices.rows[0]!.n, 1);

      const issued = await issuePasswordChallenge(ctx.actor, { cellId: LOCK_TEST_IDS.cell });
      const paused = await unlockWithPassword(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        challenge: issued.challenge,
        signature: passwordSignature(issued.challenge, true),
      }).then(
        () => null,
        (error: unknown) => error as { code?: string; retryAt?: string }
      );
      assert.equal(paused?.code, "TENANT_LOCK_PASSWORD_PAUSED");
      assert.equal(typeof paused?.retryAt, "string");
      const challengeRow = (
        await ctx.pool.query(
          "SELECT consumed_at FROM exomem_tenant_lock_challenges WHERE operation = 'password_unlock' ORDER BY created_at DESC LIMIT 1"
        )
      ).rows[0];
      assert.equal(challengeRow.consumed_at, null);

      await ctx.pool.query(
        `UPDATE exomem_tenant_lock_password_failures
         SET window_started_at = now() - interval '25 hours', paused_until = now() - interval '25 hours'
         WHERE tenant_id = $1`,
        [LOCK_TEST_IDS.tenant]
      );
      assert.equal((await lockStatus(ctx.actor)).passwordPausedUntil, null);
    } finally {
      delete process.env.EXOMEM_TENANT_LOCK_PASSWORD_BUDGET;
    }
  });

  it("refuses a replayed password challenge and signature", async () => {
    await ctx.insertCeremonyKey();
    await insertPasswordWrap();
    const issued = await issuePasswordChallenge(ctx.actor, { cellId: LOCK_TEST_IDS.cell });
    const signature = passwordSignature(issued.challenge);
    const served = await unlockWithPassword(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      challenge: issued.challenge,
      signature,
    });
    assert.equal(served.rootKeyVersion, 1);
    await assert.rejects(
      unlockWithPassword(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        challenge: issued.challenge,
        signature,
      }),
      { code: "FACTOR_REFUSED" }
    );
  });

  it("serves a passkey wrap once, refuses its replay, and refuses the same assertion after a recovery revocation", async () => {
    await ctx.insertCeremonyKey();
    const passkey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(passkey);
    const wrap = await insertPasskeyWrap(passkey);
    const options = await passkeyUnlockOptions(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      purpose: "unlock",
    });
    const assertion = passkey.assert({ challenge: options.challenge });
    const credentialId = passkey.credentialId.toString("base64url");
    const extensions = options.extensions as {
      prf?: { evalByCredential?: Record<string, { first?: string }> };
    };
    const saltRow = (
      await ctx.pool.query("SELECT prf_salt FROM exomem_tenant_lock_wraps WHERE wrap_id = $1", [
        wrap.wrap_id,
      ])
    ).rows[0]!;
    assert.equal(
      extensions.prf?.evalByCredential?.[credentialId]?.first,
      Buffer.from(prfEvalInput(saltRow.prf_salt)).toString("base64url")
    );
    const served = await unlockWithPasskey(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      response: assertion,
    });
    assert.equal(served.wrapId, wrap.wrap_id);
    assert.equal(served.wrap, wrap.ciphertext.toString("base64url"));
    await assert.rejects(
      unlockWithPasskey(ctx.actor, { cellId: LOCK_TEST_IDS.cell, response: assertion }),
      { code: "FACTOR_REFUSED" }
    );

    const secondOptions = await passkeyUnlockOptions(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      purpose: "unlock",
    });
    const secondAssertion = passkey.assert({ challenge: secondOptions.challenge });
    await ctx.pool.query(
      "UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'recovery' WHERE credential_id = $1",
      [passkey.credentialId]
    );
    await assert.rejects(
      unlockWithPasskey(ctx.actor, { cellId: LOCK_TEST_IDS.cell, response: secondAssertion }),
      { code: "PASSKEY_UNKNOWN" }
    );
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE wrap_id = $1",
          [wrap.wrap_id]
        )
      ).rows[0]!.n,
      1
    );
  });

  it("gives a recovery session no wrap or cell material through the real route handlers", async () => {
    await ctx.insertCeremonyKey();
    const wrap = await insertPasswordWrap();
    const ciphertext = wrap.ciphertext.toString("base64url");
    const recoverySession = randomUUID();
    await ctx.pool.query("UPDATE exomem_tenants SET factors_pending_since = now() WHERE id = $1", [
      LOCK_TEST_IDS.tenant,
    ]);
    await ctx.pool.query(
      "INSERT INTO exomem_recovery_sessions (id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
      [
        recoverySession,
        LOCK_TEST_IDS.tenant,
        digestSecret(ctx.recoveryCookie),
        digestSecret(ctx.recoveryCsrf),
      ]
    );
    const routes = [
      () => lockGet(ctx.browserRequest("GET", "/api/exomem/cloud/lock", undefined, true)),
      () => wrapsPost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/wraps", {}, true)),
      () => removePost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/wraps/remove", {}, true)),
      () =>
        passkeyOptionsPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/passkey/options", {}, true)
        ),
      () =>
        passkeyPost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/passkey", {}, true)),
      () =>
        passwordChallengePost(
          ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/password/challenge", {}, true)
        ),
      () =>
        passwordPost(
          ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/password", {}, true)
        ),
      () => codePost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/code", {}, true)),
      () => enablePost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/enable", {}, true)),
    ];
    for (const call of routes) {
      const response = await call();
      const text = await response.text();
      assert.notEqual(response.status, 200);
      assert.equal(text.includes(LOCK_TEST_IDS.cell), false);
      assert.equal(text.includes(ciphertext), false);
    }
  });

  it("asks a locked authenticator app for two consecutive codes on every unlock path and enable", async () => {
    await ctx.insertCeremonyKey();
    const secret = await ctx.insertTotp(true);
    const now = totpTestCode(secret);
    const next = totpTestCode(secret, new Date(Date.now() + 30_000));
    // One code, none, and two that are not consecutive: each is the pair refusal.
    const refusedCodes = [{ totpCode: now }, {}, { totpCode: now, nextTotpCode: now }];

    const passkey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(passkey);
    await insertPasskeyWrap(passkey);
    for (const codes of refusedCodes) {
      const passkeyOptions = await passkeyUnlockOptions(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        purpose: "unlock",
      });
      await assert.rejects(
        unlockWithPasskey(ctx.actor, {
          cellId: LOCK_TEST_IDS.cell,
          response: passkey.assert({ challenge: passkeyOptions.challenge }),
          ...codes,
        }),
        { code: "AUTHENTICATOR_PAIR_REQUIRED" }
      );
    }

    await insertPasswordWrap();
    for (const codes of refusedCodes) {
      const passwordChallenge = await issuePasswordChallenge(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
      });
      await assert.rejects(
        unlockWithPassword(ctx.actor, {
          cellId: LOCK_TEST_IDS.cell,
          challenge: passwordChallenge.challenge,
          signature: passwordSignature(passwordChallenge.challenge),
          ...codes,
        }),
        { code: "AUTHENTICATOR_PAIR_REQUIRED" }
      );
    }
    // The right password's unit comes back even though the app refused.
    const failures = await ctx.pool.query(
      "SELECT failures FROM exomem_tenant_lock_password_failures WHERE tenant_id = $1",
      [LOCK_TEST_IDS.tenant]
    );
    assert.equal(failures.rows[0].failures, 0);

    const recovery = await ctx.addCodeKey("recovery", 1);
    await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, code_key_id, wrap_format_version, root_key_version, ciphertext)
       VALUES ($1, $2, 'recovery_code', $3, 1, 1, $4)`,
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant, recovery.id, lockCiphertext()]
    );
    for (const codes of refusedCodes) {
      await assert.rejects(
        unlockCodeWrap(ctx.actor, { cellId: LOCK_TEST_IDS.cell, kind: "recovery", ...codes }),
        { code: "AUTHENTICATOR_PAIR_REQUIRED" }
      );
    }

    // Enable checks the app last, so this one carries a valid proof and a ready cell to reach it.
    await ctx.pool.query(
      "UPDATE exomem_tenant_lock_keys SET saved_code_confirmed_at = now() WHERE cell_id = $1",
      [LOCK_TEST_IDS.cell]
    );
    await ctx.insertEmailCheck();
    const enableArgs = {
      recipient: "age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2z",
      codeKeys: [{ kind: recovery.kind, version: recovery.version, publicKey: recovery.publicKey }],
    };
    const enableChallenge = await ctx.issue("firstTenantLockedStatement", enableArgs);
    await assert.rejects(
      signFirstTenantLockedStatement(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        ...enableArgs,
        proof: ctx.proofFor({
          op: "firstTenantLockedStatement",
          args: enableArgs,
          challenge: enableChallenge.challenge,
        }),
        totpCode: now,
      }),
      { code: "AUTHENTICATOR_PAIR_REQUIRED" }
    );

    const status = await lockStatus(ctx.actor);
    assert.equal(status.totpRequired, true);
    assert.equal(status.totpLocked, true);
    const untouched = await ctx.pool.query(
      "SELECT last_accepted_step, consecutive_misses FROM exomem_totp_authenticators"
    );
    assert.deepEqual(untouched.rows[0], { last_accepted_step: null, consecutive_misses: 0 });

    // The pair, sent as Home sends it, serves the wrap and lifts the app's lock; both steps are spent.
    const served = await codePost(
      ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/code", {
        cellId: LOCK_TEST_IDS.cell,
        kind: "recovery",
        totpCode: now,
        nextTotpCode: next,
      })
    );
    assert.equal(served.status, 200);
    assert.equal(typeof ((await served.json()) as { wrap: unknown }).wrap, "string");
    assert.equal((await lockStatus(ctx.actor)).totpLocked, false);
    await assert.rejects(
      unlockCodeWrap(ctx.actor, { cellId: LOCK_TEST_IDS.cell, kind: "recovery", totpCode: next }),
      { code: "FACTOR_REFUSED" }
    );
  });

  it("bounds a locked app's pair tries per session, compares nothing past the budget, gives a right pair's unit back and leaves the owner's other session its own tries", async () => {
    await ctx.insertCeremonyKey();
    const secret = await ctx.insertTotp(true);
    const recovery = await ctx.addCodeKey("recovery", 1);
    await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, code_key_id, wrap_format_version, root_key_version, ciphertext)
       VALUES ($1, $2, 'recovery_code', $3, 1, 1, $4)`,
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant, recovery.id, lockCiphertext()]
    );
    const now = totpTestCode(secret);
    const pair = {
      totpCode: now,
      nextTotpCode: totpTestCode(secret, new Date(Date.now() + 30_000)),
    };
    const unlock = (codes: { totpCode: string; nextTotpCode: string }) =>
      unlockCodeWrap(ctx.actor, { cellId: LOCK_TEST_IDS.cell, kind: "recovery", ...codes });
    const rule = EXOMEM_RATE_LIMITS.tenantLockAppPairSession;
    const spent = async () => {
      const { rows } = await ctx.pool.query(
        "SELECT admitted_count FROM exomem_rate_limit_buckets WHERE scope = $1",
        [rule.scope]
      );
      return (rows[0]?.admitted_count as number | undefined) ?? 0;
    };

    // A wrong pair draws a unit; the right pair after it passes and draws none.
    await assert.rejects(unlock({ totpCode: now, nextTotpCode: now }), {
      code: "AUTHENTICATOR_PAIR_REQUIRED",
    });
    assert.equal(await spent(), 1);
    assert.equal(typeof (await unlock(pair)).wrap, "string");
    assert.equal(await spent(), 1);

    // Past the budget even the right pair is refused before any compare: the app stays locked
    // and no time step is spent.
    await ctx.pool.query(
      "UPDATE exomem_totp_authenticators SET locked_at = now(), last_accepted_step = NULL"
    );
    for (let tried = 1; tried < rule.limit; tried += 1) {
      await assert.rejects(unlock({ totpCode: now, nextTotpCode: now }), {
        code: "AUTHENTICATOR_PAIR_REQUIRED",
      });
    }
    assert.equal(await spent(), rule.limit);
    await assert.rejects(unlock(pair), { code: "RATE_LIMITED" });
    const app = await ctx.pool.query(
      "SELECT locked_at, last_accepted_step FROM exomem_totp_authenticators"
    );
    assert.notEqual(app.rows[0].locked_at, null);
    assert.equal(app.rows[0].last_accepted_step, null);

    // The spent budget belongs to that session: the owner's other session still passes the pair.
    const ownerSession = "6f1d2c3b-4a59-4e8f-9d7c-0b1a2c3d4e5f";
    await ctx.pool.query(
      `INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at, auth_methods)
       VALUES ($1, $2, $3, decode(repeat('ab', 32), 'hex'), decode(repeat('cd', 32), 'hex'), now() + interval '1 hour', ARRAY['email_code', 'totp'])`,
      [ownerSession, LOCK_TEST_IDS.user, LOCK_TEST_IDS.tenant]
    );
    const owned = await unlockCodeWrap(
      { ...ctx.actor, sessionId: ownerSession },
      { cellId: LOCK_TEST_IDS.cell, kind: "recovery", ...pair }
    );
    assert.equal(typeof owned.wrap, "string");
  });

  it("answers the miss that reaches the app's limit inside an unlock instead of waiting on its own row lock", async () => {
    await ctx.insertCeremonyKey();
    await ctx.insertTotp();
    const recovery = await ctx.addCodeKey("recovery", 1);
    await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, code_key_id, wrap_format_version, root_key_version, ciphertext)
       VALUES ($1, $2, 'recovery_code', $3, 1, 1, $4)`,
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant, recovery.id, lockCiphertext()]
    );
    await ctx.pool.query("UPDATE exomem_totp_authenticators SET consecutive_misses = 99");

    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the 100th miss hung")), 10_000);
    });
    try {
      await assert.rejects(
        Promise.race([
          unlockCodeWrap(ctx.actor, {
            cellId: LOCK_TEST_IDS.cell,
            kind: "recovery",
            totpCode: "000000",
          }),
          hung,
        ]),
        // The miss that locks the app answers with what the next try must carry.
        { code: "AUTHENTICATOR_PAIR_REQUIRED" }
      );
    } finally {
      clearTimeout(timer);
    }
    const app = await ctx.pool.query(
      "SELECT consecutive_misses, locked_at FROM exomem_totp_authenticators"
    );
    assert.equal(app.rows[0].consecutive_misses, 100);
    assert.notEqual(app.rows[0].locked_at, null);
    const notices = await ctx.pool.query(
      "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE dedupe_key LIKE '%:app_locked:%'"
    );
    assert.equal(notices.rows[0].n, 1);
  });

  it("answers concurrent misses at the app's limit in bounded time and leaves no transaction open", async () => {
    await ctx.insertCeremonyKey();
    await ctx.insertTotp();
    const recovery = await ctx.addCodeKey("recovery", 1);
    await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, code_key_id, wrap_format_version, root_key_version, ciphertext)
       VALUES ($1, $2, 'recovery_code', $3, 1, 1, $4)`,
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant, recovery.id, lockCiphertext()]
    );
    await ctx.pool.query("UPDATE exomem_totp_authenticators SET consecutive_misses = 99");

    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("a concurrent miss at the limit hung")), 15_000);
    });
    const miss = () =>
      unlockCodeWrap(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        kind: "recovery",
        totpCode: "000000",
      })
        .then(() => "served")
        .catch((error: { code?: string }) => error.code ?? "no code");
    let answers: string[];
    try {
      answers = await Promise.race([Promise.all([miss(), miss(), miss()]), hung]);
    } finally {
      clearTimeout(timer);
    }
    // The first miss locks the app; the two after it find it locked. Each asks for the pair.
    assert.deepEqual(answers, Array(3).fill("AUTHENTICATOR_PAIR_REQUIRED"));
    const app = await ctx.pool.query(
      "SELECT consecutive_misses, locked_at FROM exomem_totp_authenticators"
    );
    assert.equal(app.rows[0].consecutive_misses, 100);
    assert.notEqual(app.rows[0].locked_at, null);
    const notices = await ctx.pool.query(
      "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE dedupe_key LIKE '%:app_locked:%'"
    );
    assert.equal(notices.rows[0].n, 1);
    // Other integration suites share the database and can hold their own transactions open.
    const open = await ctx.pool.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND application_name = current_setting('application_name')
         AND state LIKE 'idle in transaction%'`
    );
    assert.equal(open.rows[0].n, 0);
  });

  it("never exposes the password check public key from any lock route response", async () => {
    await ctx.insertCeremonyKey();
    await insertPasswordWrap();
    const responses = [
      await lockGet(ctx.browserRequest("GET", "/api/exomem/cloud/lock")),
      await challengePost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/challenge", {})),
      await ceremonyKeyPost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/ceremony-key", {})),
      await statementPost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/statement", {})),
      await enablePost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/enable", {})),
      await wrapsPost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/wraps", {})),
      await removePost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/wraps/remove", {})),
      await passkeyOptionsPost(
        ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/passkey/options", {
          cellId: LOCK_TEST_IDS.cell,
          purpose: "unlock",
        })
      ),
      await passkeyPost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/passkey", {})),
      await passwordChallengePost(
        ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/password/challenge", {
          cellId: LOCK_TEST_IDS.cell,
        })
      ),
      await passwordPost(ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/password", {})),
      await codePost(
        ctx.browserRequest("POST", "/api/exomem/cloud/lock/unlock/code", {
          cellId: LOCK_TEST_IDS.cell,
          kind: "recovery",
        })
      ),
    ];
    const keyHex = checkPublicKey.toString("hex");
    const keyB64Url = checkPublicKey.toString("base64url");
    const keyB64 = checkPublicKey.toString("base64");
    for (const response of responses) {
      const text = await response.text();
      assert.equal(text.includes(keyHex), false, `${response.status}: hex key leaked`);
      assert.equal(text.includes(keyB64Url), false, `${response.status}: base64url key leaked`);
      assert.equal(text.includes(keyB64), false, `${response.status}: base64 key leaked`);
    }
  });
});
