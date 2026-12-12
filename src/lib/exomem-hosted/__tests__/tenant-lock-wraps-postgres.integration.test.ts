import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { CeremonyArguments } from "../ceremony-proof";
import { withExomemTransaction } from "../db";
import { signFirstTenantLockedStatement } from "../tenant-lock";
import { passkeyEnrolmentCandidates, passkeyUnlockOptions } from "../tenant-lock-unlock";
import {
  dismissTenantLockHomeNotice,
  listTenantLockHomeNotices,
  queueTenantLockNotice,
  TENANT_LOCK_HOME_NOTICE_LIMIT,
} from "../tenant-lock-notices";
import { enrolLockWrap, removeLockWrap } from "../tenant-lock-wraps";
import { startTenantLockWait } from "../tenant-lock-waits";
import {
  createLockTestContext,
  lockCiphertext,
  LOCK_TEST_IDS,
  type LockTestContext,
  totpTestCode,
} from "./tenant-lock-test-fixtures";
import { SoftwarePasskey } from "./software-passkey";

// Wrap enrolment, replacement, removal and the enable transaction against real PostgreSQL.

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const RECIPIENT = "age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2z";

describe("tenant lock wraps against real PostgreSQL", { skip: !DATABASE_URL }, () => {
  let ctx: LockTestContext;

  before(async () => {
    ctx = await createLockTestContext(
      DATABASE_URL!,
      `tenant_lock_wraps_${randomUUID().replaceAll("-", "")}`
    );
  });
  beforeEach(() => ctx.reset());
  after(() => ctx.close());

  function passwordArgs(publicKey = randomBytes(32)): CeremonyArguments["enrolLockWrap"] {
    return {
      method: "password",
      wrap: lockCiphertext().toString("base64url"),
      credentialId: null,
      prfSalt: null,
      password: {
        salt: randomBytes(16).toString("base64url"),
        memoryKiB: 65536,
        iterations: 3,
        parallelism: 4,
        checkPublicKey: publicKey.toString("base64url"),
      },
      codeKey: null,
    };
  }

  function codeArgs(
    kind: "recovery" | "contact",
    version: number
  ): CeremonyArguments["enrolLockWrap"] {
    return {
      method: kind === "recovery" ? "recovery_code" : "contact_code",
      wrap: lockCiphertext().toString("base64url"),
      credentialId: null,
      prfSalt: null,
      password: null,
      codeKey: { kind, version, publicKey: randomBytes(32).toString("hex") },
    };
  }

  async function enrol(
    args: CeremonyArguments["enrolLockWrap"],
    cell = LOCK_TEST_IDS.cell,
    proofCell = cell
  ) {
    const issued = await ctx.issue("enrolLockWrap", args, cell);
    return enrolLockWrap(ctx.actor, {
      cellId: cell,
      arguments: args,
      proof: ctx.proofFor({
        op: "enrolLockWrap",
        args,
        cell: proofCell,
        challenge: issued.challenge,
      }),
      savedCodeConfirmed: true,
    });
  }

  async function remove(wrapId: string) {
    const args = { wrapId };
    const issued = await ctx.issue("removeLockWrap", args);
    await removeLockWrap(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      wrapId,
      proof: ctx.proofFor({ op: "removeLockWrap", args, challenge: issued.challenge }),
    });
  }

  async function insertPasswordWrap() {
    const inserted = await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, wrap_format_version, root_key_version, ciphertext, password_salt, argon2_memory_kib, argon2_iterations, argon2_parallelism, check_public_key)
       VALUES ($1, $2, 'password', 1, 1, $3, $4, 65536, 3, 4, $5) RETURNING wrap_id`,
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant, lockCiphertext(), randomBytes(16), randomBytes(32)]
    );
    return inserted.rows[0]!.wrap_id as string;
  }

  async function insertCodeWrap(codeKeyId: string, method: "recovery_code" | "contact_code") {
    const inserted = await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, code_key_id, wrap_format_version, root_key_version, ciphertext)
       VALUES ($1, $2, $3, $4, 1, 1, $5) RETURNING wrap_id`,
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant, method, codeKeyId, lockCiphertext()]
    );
    return inserted.rows[0]!.wrap_id as string;
  }

  it("refuses wrap enrolment without or with a wrong authenticator code, writes no wrap and counts the miss", async () => {
    await ctx.insertCeremonyKey();
    const secret = await ctx.insertTotp();
    const args = passwordArgs();

    for (const totpCode of [null, "000000"]) {
      const issued = await ctx.issue("enrolLockWrap", args);
      await assert.rejects(
        enrolLockWrap(ctx.actor, {
          cellId: LOCK_TEST_IDS.cell,
          arguments: args,
          proof: ctx.proofFor({ op: "enrolLockWrap", args, challenge: issued.challenge }),
          savedCodeConfirmed: false,
          totpCode,
        }),
        { code: "FACTOR_REFUSED" }
      );
      // The refusal commits so the app's try counts, and the challenge it used goes with it: Home
      // issues a new one for every send.
      const challenge = (
        await ctx.pool.query(
          "SELECT consumed_at FROM exomem_tenant_lock_challenges WHERE challenge_digest IS NOT NULL ORDER BY created_at DESC LIMIT 1"
        )
      ).rows[0]!;
      assert.notEqual(challenge.consumed_at, null);
    }
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE cell_id = $1",
          [LOCK_TEST_IDS.cell]
        )
      ).rows[0]!.n,
      0
    );
    const misses = (
      await ctx.pool.query(
        "SELECT consecutive_misses FROM exomem_totp_authenticators WHERE tenant_id = $1",
        [LOCK_TEST_IDS.tenant]
      )
    ).rows[0]!;
    assert.equal(misses.consecutive_misses, 1);

    const issued = await ctx.issue("enrolLockWrap", args);
    const enrolled = await enrolLockWrap(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      arguments: args,
      proof: ctx.proofFor({ op: "enrolLockWrap", args, challenge: issued.challenge }),
      savedCodeConfirmed: false,
      totpCode: totpTestCode(secret),
    });
    assert.equal(typeof enrolled.wrapId, "string");
  });

  it("requires a current authenticator code for wrap removal", async () => {
    await ctx.insertCeremonyKey();
    const secret = await ctx.insertTotp();
    const wrapId = await insertPasswordWrap();
    const otherPasskey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(otherPasskey);
    await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, credential_id, wrap_format_version, root_key_version, ciphertext, prf_salt)
       VALUES ($1, $2, 'prf_passkey', $3, 1, 1, $4, $5)`,
      [
        LOCK_TEST_IDS.cell,
        LOCK_TEST_IDS.tenant,
        otherPasskey.credentialId,
        lockCiphertext(),
        randomBytes(32),
      ]
    );
    const args = { wrapId };

    const refusedIssue = await ctx.issue("removeLockWrap", args);
    await assert.rejects(
      removeLockWrap(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        wrapId,
        proof: ctx.proofFor({ op: "removeLockWrap", args, challenge: refusedIssue.challenge }),
      }),
      { code: "FACTOR_REFUSED" }
    );
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE wrap_id = $1",
          [wrapId]
        )
      ).rows[0]!.n,
      1
    );

    const issued = await ctx.issue("removeLockWrap", args);
    await removeLockWrap(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      wrapId,
      proof: ctx.proofFor({ op: "removeLockWrap", args, challenge: issued.challenge }),
      totpCode: totpTestCode(secret),
    });
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE wrap_id = $1",
          [wrapId]
        )
      ).rows[0]!.n,
      0
    );
  });

  it("asks a locked authenticator app for two consecutive codes at wrap enrolment", async () => {
    await ctx.insertCeremonyKey();
    const secret = await ctx.insertTotp(true);
    const args = passwordArgs();
    const enrolWith = async (codes: { totpCode?: string; nextTotpCode?: string }) => {
      const issued = await ctx.issue("enrolLockWrap", args);
      return enrolLockWrap(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        arguments: args,
        proof: ctx.proofFor({ op: "enrolLockWrap", args, challenge: issued.challenge }),
        savedCodeConfirmed: true,
        ...codes,
      });
    };
    const now = totpTestCode(secret);
    await assert.rejects(enrolWith({}), { code: "AUTHENTICATOR_PAIR_REQUIRED" });
    await assert.rejects(enrolWith({ totpCode: now }), { code: "AUTHENTICATOR_PAIR_REQUIRED" });
    await assert.rejects(enrolWith({ totpCode: now, nextTotpCode: now }), {
      code: "AUTHENTICATOR_PAIR_REQUIRED",
    });
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE cell_id = $1",
          [LOCK_TEST_IDS.cell]
        )
      ).rows[0]!.n,
      0
    );

    const next = totpTestCode(secret, new Date(Date.now() + 30_000));
    const enrolled = await enrolWith({ totpCode: now, nextTotpCode: next });
    assert.equal(typeof enrolled.wrapId, "string");
    const app = await ctx.pool.query(
      "SELECT locked_at, consecutive_misses FROM exomem_totp_authenticators WHERE tenant_id = $1",
      [LOCK_TEST_IDS.tenant]
    );
    assert.deepEqual(app.rows[0], { locked_at: null, consecutive_misses: 0 });
  });

  it("refuses an enrolment proof made for another cell and writes no wrap", async () => {
    await ctx.insertCeremonyKey();
    const rekey = await ctx.pool.connect();
    try {
      await rekey.query("BEGIN");
      await rekey.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'read_only', rekey_prior_state = 'running', rekey_new_cell_id = $2, rekey_retry_at = now() + interval '15 minutes' WHERE cell_id = $1",
        [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.otherCell]
      );
      await rekey.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)",
        [LOCK_TEST_IDS.otherCell, LOCK_TEST_IDS.tenant]
      );
      await rekey.query("COMMIT");
    } catch (error) {
      await rekey.query("ROLLBACK");
      throw error;
    } finally {
      rekey.release();
    }
    await ctx.insertCeremonyKey(LOCK_TEST_IDS.otherCell);
    const args = passwordArgs();
    await assert.rejects(enrol(args, LOCK_TEST_IDS.otherCell, LOCK_TEST_IDS.cell), {
      code: "CEREMONY_PROOF_REFUSED",
    });
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE cell_id = $1",
          [LOCK_TEST_IDS.otherCell]
        )
      ).rows[0]!.n,
      0
    );
  });

  it("enrols a passkey wrap only with the credential's fresh lock assertion", async () => {
    await ctx.insertCeremonyKey();
    const passkey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(passkey);
    const options = await passkeyUnlockOptions(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      purpose: "enrol",
      credentialId: passkey.credentialId.toString("base64url"),
    });
    const args: CeremonyArguments["enrolLockWrap"] = {
      method: "prf_passkey",
      wrap: lockCiphertext().toString("base64url"),
      credentialId: passkey.credentialId.toString("base64url"),
      prfSalt: randomBytes(32).toString("base64url"),
      password: null,
      codeKey: null,
    };
    const issued = await ctx.issue("enrolLockWrap", args);
    const enrolled = await enrolLockWrap(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      arguments: args,
      response: passkey.assert({ challenge: options.challenge }),
      proof: ctx.proofFor({ op: "enrolLockWrap", args, challenge: issued.challenge }),
      savedCodeConfirmed: false,
    });
    const row = (
      await ctx.pool.query(
        "SELECT method, credential_id, prf_salt FROM exomem_tenant_lock_wraps WHERE wrap_id = $1",
        [enrolled.wrapId]
      )
    ).rows[0]!;
    assert.equal(row.method, "prf_passkey");
    assert.equal(Buffer.from(row.credential_id).equals(passkey.credentialId), true);
    assert.equal(Buffer.from(row.prf_salt).toString("base64url"), args.prfSalt);
  });

  it("refuses enrolment of a cross-platform hybrid passkey and writes no wrap for it", async () => {
    await ctx.insertCeremonyKey();
    const deniedPasskey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(deniedPasskey, {
      attachment: "cross-platform",
      transports: ["hybrid", "internal"],
    });
    const unlockingPasskey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(unlockingPasskey, {
      attachment: "platform",
      transports: ["internal"],
    });
    await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, credential_id, wrap_format_version, root_key_version, ciphertext, prf_salt)
       VALUES ($1, $2, 'prf_passkey', $3, 1, 1, $4, $5)`,
      [
        LOCK_TEST_IDS.cell,
        LOCK_TEST_IDS.tenant,
        unlockingPasskey.credentialId,
        lockCiphertext(),
        randomBytes(32),
      ]
    );
    const unlockOptions = await passkeyUnlockOptions(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      purpose: "unlock",
    });
    const args: CeremonyArguments["enrolLockWrap"] = {
      method: "prf_passkey",
      wrap: lockCiphertext().toString("base64url"),
      credentialId: deniedPasskey.credentialId.toString("base64url"),
      prfSalt: randomBytes(32).toString("base64url"),
      password: null,
      codeKey: null,
    };
    const issued = await ctx.issue("enrolLockWrap", args);
    await assert.rejects(
      enrolLockWrap(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        arguments: args,
        response: deniedPasskey.assert({ challenge: unlockOptions.challenge }),
        proof: ctx.proofFor({ op: "enrolLockWrap", args, challenge: issued.challenge }),
        savedCodeConfirmed: false,
        browser: "chrome",
      }),
      { code: "PASSKEY_DENIED" }
    );
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE credential_id = $1",
          [deniedPasskey.credentialId]
        )
      ).rows[0]!.n,
      0
    );
  });

  it("refuses enrol options for a denied passkey", async () => {
    await ctx.insertCeremonyKey();
    const passkey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(passkey, {
      attachment: "cross-platform",
      transports: ["hybrid", "internal"],
    });
    await assert.rejects(
      passkeyUnlockOptions(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        purpose: "enrol",
        credentialId: passkey.credentialId.toString("base64url"),
        browser: "chrome",
      }),
      { code: "PASSKEY_DENIED" }
    );
  });

  it("returns denied and untested enrolment candidates", async () => {
    await ctx.insertCeremonyKey();
    const deniedPasskey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(deniedPasskey, {
      attachment: "cross-platform",
      transports: ["hybrid", "internal"],
    });
    const platformPasskey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(platformPasskey, {
      attachment: "platform",
      transports: ["hybrid", "internal"],
    });
    const candidates = await passkeyEnrolmentCandidates(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      browser: "chrome",
    });
    const byCredential = new Map(
      candidates.map((candidate) => [candidate.credentialId, candidate] as const)
    );
    const denied = byCredential.get(deniedPasskey.credentialId.toString("base64url"));
    assert.equal(denied?.verdict, "denied");
    assert.match(denied?.reason ?? "", /QR code/);
    assert.equal(
      byCredential.get(platformPasskey.credentialId.toString("base64url"))?.verdict,
      "untested"
    );
  });

  it("refuses to replace a passkey wrap with the same PRF salt and keeps the old wrap unchanged", async () => {
    await ctx.insertCeremonyKey();
    const passkey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(passkey);
    const salt = randomBytes(32).toString("base64url");
    const firstArgs: CeremonyArguments["enrolLockWrap"] = {
      method: "prf_passkey",
      wrap: lockCiphertext().toString("base64url"),
      credentialId: passkey.credentialId.toString("base64url"),
      prfSalt: salt,
      password: null,
      codeKey: null,
    };
    const firstOptions = await passkeyUnlockOptions(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      purpose: "enrol",
      credentialId: firstArgs.credentialId,
    });
    const firstIssued = await ctx.issue("enrolLockWrap", firstArgs);
    const first = await enrolLockWrap(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      arguments: firstArgs,
      response: passkey.assert({ challenge: firstOptions.challenge }),
      proof: ctx.proofFor({
        op: "enrolLockWrap",
        args: firstArgs,
        challenge: firstIssued.challenge,
      }),
      savedCodeConfirmed: false,
    });
    const before = (
      await ctx.pool.query(
        "SELECT ciphertext, prf_salt FROM exomem_tenant_lock_wraps WHERE wrap_id = $1",
        [first.wrapId]
      )
    ).rows[0]!;

    const secondArgs: CeremonyArguments["enrolLockWrap"] = {
      ...firstArgs,
      wrap: lockCiphertext().toString("base64url"),
    };
    const secondOptions = await passkeyUnlockOptions(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      purpose: "enrol",
      credentialId: secondArgs.credentialId,
    });
    const secondIssued = await ctx.issue("enrolLockWrap", secondArgs);
    await assert.rejects(
      enrolLockWrap(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        arguments: secondArgs,
        response: passkey.assert({ challenge: secondOptions.challenge }),
        proof: ctx.proofFor({
          op: "enrolLockWrap",
          args: secondArgs,
          challenge: secondIssued.challenge,
        }),
        savedCodeConfirmed: false,
      }),
      { code: "INVALID_REQUEST" }
    );

    const rows = await ctx.pool.query(
      `SELECT wrap_id, ciphertext, prf_salt FROM exomem_tenant_lock_wraps
       WHERE cell_id = $1 AND tenant_id = $2 AND method = 'prf_passkey' AND credential_id = $3`,
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant, passkey.credentialId]
    );
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0]!.wrap_id, first.wrapId);
    assert.equal(
      Buffer.from(rows.rows[0]!.ciphertext).equals(Buffer.from(before.ciphertext)),
      true
    );
    assert.equal(Buffer.from(rows.rows[0]!.prf_salt).toString("base64url"), salt);
  });

  it("stages a pre-enable recovery-code key without touching the live key, then applies it at enable", async () => {
    await ctx.insertCeremonyKey();
    const original = await ctx.addCodeKey("recovery", 1);
    const staged = codeArgs("recovery", 2);
    const enrolment = await enrol(staged);

    let keys = await ctx.pool.query(
      `SELECT key.id, key.version, key.public_key, key.revoked_at FROM exomem_code_keys AS key
       WHERE key.tenant_id = $1 AND key.kind = 'recovery' ORDER BY key.version`,
      [LOCK_TEST_IDS.tenant]
    );
    assert.equal(keys.rows.length, 1);
    assert.equal(keys.rows[0]!.id, original.id);
    assert.equal(keys.rows[0]!.revoked_at, null);
    assert.equal(Buffer.from(keys.rows[0]!.public_key).toString("hex"), original.publicKey);
    const pending = await ctx.pool.query(
      `SELECT code_key_id, pending_code_key_kind, pending_code_key_version,
              lower(encode(pending_code_key_public_key, 'hex')) AS pending_public_key
       FROM exomem_tenant_lock_wraps WHERE wrap_id = $1`,
      [enrolment.wrapId]
    );
    assert.equal(pending.rows[0]!.code_key_id, null);
    assert.equal(pending.rows[0]!.pending_code_key_kind, "recovery");
    assert.equal(pending.rows[0]!.pending_code_key_version, 2);
    assert.equal(pending.rows[0]!.pending_public_key, staged.codeKey!.publicKey);

    await enrol(passwordArgs());
    await ctx.insertEmailCheck();
    const wrongArgs = { recipient: RECIPIENT, codeKeys: [original] };
    const wrongIssued = await ctx.issue("firstTenantLockedStatement", wrongArgs);
    await assert.rejects(
      signFirstTenantLockedStatement(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        recipient: RECIPIENT,
        codeKeys: [original],
        proof: ctx.proofFor({
          op: "firstTenantLockedStatement",
          args: wrongArgs,
          challenge: wrongIssued.challenge,
        }),
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    keys = await ctx.pool.query(
      `SELECT key.id, key.version, key.public_key, key.revoked_at FROM exomem_code_keys AS key
       WHERE key.tenant_id = $1 AND key.kind = 'recovery' ORDER BY key.version`,
      [LOCK_TEST_IDS.tenant]
    );
    assert.equal(keys.rows.length, 1);
    assert.equal(keys.rows[0]!.id, original.id);
    assert.equal(keys.rows[0]!.revoked_at, null);

    await ctx.insertEmailCheck();
    const args = { recipient: RECIPIENT, codeKeys: [staged.codeKey!] };
    const issued = await ctx.issue("firstTenantLockedStatement", args);
    const result = await signFirstTenantLockedStatement(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      recipient: RECIPIENT,
      codeKeys: [staged.codeKey!],
      proof: ctx.proofFor({ op: "firstTenantLockedStatement", args, challenge: issued.challenge }),
    });
    assert.equal(result.generation, 1);

    keys = await ctx.pool.query(
      `SELECT key.id, key.version, key.public_key, key.revoked_at FROM exomem_code_keys AS key
       WHERE key.tenant_id = $1 AND key.kind = 'recovery' ORDER BY key.version`,
      [LOCK_TEST_IDS.tenant]
    );
    assert.equal(keys.rows.length, 2);
    assert.notEqual(keys.rows[0]!.revoked_at, null);
    assert.equal(keys.rows[1]!.revoked_at, null);
    assert.equal(Buffer.from(keys.rows[1]!.public_key).toString("hex"), staged.codeKey!.publicKey);
    const applied = await ctx.pool.query(
      `SELECT code_key_id, pending_code_key_kind, pending_code_key_version, pending_code_key_public_key
       FROM exomem_tenant_lock_wraps WHERE wrap_id = $1`,
      [enrolment.wrapId]
    );
    assert.equal(applied.rows[0]!.code_key_id, keys.rows[1]!.id);
    assert.equal(applied.rows[0]!.pending_code_key_kind, null);
    assert.equal(applied.rows[0]!.pending_code_key_version, null);
    assert.equal(applied.rows[0]!.pending_code_key_public_key, null);
  });

  it("enforces the last-unlock-method and recovery-wrap removal rules but allows an inert passkey wrap", async () => {
    await ctx.insertCeremonyKey();
    const recoveryKey = await ctx.addCodeKey("recovery");
    const recoveryWrap = await insertCodeWrap(recoveryKey.id, "recovery_code");
    const passwordWrap = await insertPasswordWrap();
    const passkey = new SoftwarePasskey("app.example.test", "https://app.example.test");
    await ctx.insertPasskey(passkey);
    await ctx.pool.query(
      "UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'recovery' WHERE credential_id = $1",
      [passkey.credentialId]
    );
    const inert = await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, credential_id, wrap_format_version, root_key_version, ciphertext, prf_salt)
       VALUES ($1, $2, 'prf_passkey', $3, 1, 1, $4, $5) RETURNING wrap_id`,
      [
        LOCK_TEST_IDS.cell,
        LOCK_TEST_IDS.tenant,
        passkey.credentialId,
        lockCiphertext(),
        randomBytes(32),
      ]
    );

    await assert.rejects(remove(passwordWrap), { code: "TENANT_LOCK_LAST_UNLOCK_METHOD" });
    await assert.rejects(remove(recoveryWrap), { code: "TENANT_LOCK_LAST_RECOVERY_WRAP" });
    await remove(inert.rows[0]!.wrap_id as string);
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE wrap_id = $1",
          [inert.rows[0]!.wrap_id]
        )
      ).rows[0]!.n,
      0
    );
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE wrap_id = $1",
          [passwordWrap]
        )
      ).rows[0]!.n,
      1
    );
  });

  it("turns the lock on once and queues exactly one lock-enabled notice", async () => {
    await ctx.insertCeremonyKey();
    const recovery = await ctx.addCodeKey("recovery", 1);
    const contact = await ctx.addCodeKey("contact", 2);
    await insertCodeWrap(recovery.id, "recovery_code");
    await insertCodeWrap(contact.id, "contact_code");
    await insertPasswordWrap();
    await ctx.pool.query(
      "UPDATE exomem_tenant_lock_keys SET saved_code_confirmed_at = now() WHERE cell_id = $1",
      [LOCK_TEST_IDS.cell]
    );
    await ctx.insertEmailCheck();
    const codeKeys = [
      { kind: "recovery" as const, version: recovery.version, publicKey: recovery.publicKey },
      { kind: "contact" as const, version: contact.version, publicKey: contact.publicKey },
    ];
    const args = { recipient: RECIPIENT, codeKeys };
    const issued = await ctx.issue("firstTenantLockedStatement", args);
    const result = await signFirstTenantLockedStatement(ctx.actor, {
      cellId: LOCK_TEST_IDS.cell,
      recipient: RECIPIENT,
      codeKeys,
      proof: ctx.proofFor({ op: "firstTenantLockedStatement", args, challenge: issued.challenge }),
    });
    assert.equal(result.generation, 1);
    const notices = await ctx.pool.query(
      "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind = 'tenant_lock_notice' AND dedupe_key = $1",
      [`tenant_lock_notice:lock_enabled:${LOCK_TEST_IDS.cell}`]
    );
    assert.equal(notices.rows[0]!.n, 1);
    const homeNotices = await ctx.pool.query(
      `SELECT change, retry_at, seen_at FROM exomem_tenant_lock_home_notices
       WHERE tenant_id = $1 AND dedupe_key = $2`,
      [LOCK_TEST_IDS.tenant, `tenant_lock_notice:lock_enabled:${LOCK_TEST_IDS.cell}`]
    );
    assert.equal(homeNotices.rows.length, 1);
    assert.equal(homeNotices.rows[0]!.change, "lock_enabled");
    assert.equal(homeNotices.rows[0]!.retry_at, null);
    assert.equal(homeNotices.rows[0]!.seen_at, null);
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT enable_notice_queued_at IS NOT NULL AS queued FROM exomem_tenant_lock_keys WHERE cell_id = $1",
          [LOCK_TEST_IDS.cell]
        )
      ).rows[0]!.queued,
      true
    );
  });

  // Task 5.20: on an account with the authenticator app, turning the lock on also needs its
  // current code; a missing or wrong code is refused before the email check is used.
  it("refuses turning the lock on without or with a wrong app code, and turns it on with the current one", async () => {
    await ctx.insertCeremonyKey();
    const recovery = await ctx.addCodeKey("recovery", 1);
    await insertCodeWrap(recovery.id, "recovery_code");
    await insertPasswordWrap();
    await ctx.pool.query(
      "UPDATE exomem_tenant_lock_keys SET saved_code_confirmed_at = now() WHERE cell_id = $1",
      [LOCK_TEST_IDS.cell]
    );
    const secret = await ctx.insertTotp();
    await ctx.insertEmailCheck();
    const codeKeys = [
      { kind: "recovery" as const, version: recovery.version, publicKey: recovery.publicKey },
    ];
    const args = { recipient: RECIPIENT, codeKeys };
    const enable = async (totpCode: string | null) => {
      const issued = await ctx.issue("firstTenantLockedStatement", args);
      return signFirstTenantLockedStatement(ctx.actor, {
        cellId: LOCK_TEST_IDS.cell,
        recipient: RECIPIENT,
        codeKeys,
        proof: ctx.proofFor({
          op: "firstTenantLockedStatement",
          args,
          challenge: issued.challenge,
        }),
        totpCode,
      });
    };
    const now = Date.now();
    const nearby = new Set(
      [-30_000, 0, 30_000].map((shift) => totpTestCode(secret, new Date(now + shift)))
    );
    let wrong = 0;
    while (nearby.has(String(wrong).padStart(6, "0"))) wrong += 1;

    await assert.rejects(enable(null), { code: "FACTOR_REFUSED" });
    await assert.rejects(enable(String(wrong).padStart(6, "0")), { code: "FACTOR_REFUSED" });
    const lockedYet = async () =>
      (
        await ctx.pool.query(
          "SELECT first_tenant_locked_statement_at IS NOT NULL AS on FROM exomem_tenant_lock_keys WHERE cell_id = $1",
          [LOCK_TEST_IDS.cell]
        )
      ).rows[0]!.on as boolean;
    assert.equal(await lockedYet(), false);

    const result = await enable(totpTestCode(secret));
    assert.equal(result.generation, 1);
    assert.equal(await lockedYet(), true);
  });

  it("cancels the tenant's live wait when a wrap is enrolled and when one is removed", async () => {
    await ctx.insertCeremonyKey();
    await ctx.enableDirectly();
    const startWait = async () => {
      await ctx.insertEmailCheck();
      return startTenantLockWait(ctx.actor, { operation: "export" });
    };
    const waitState = async (waitId: string) =>
      (
        await ctx.pool.query("SELECT state FROM exomem_tenant_lock_waits WHERE wait_id = $1", [
          waitId,
        ])
      ).rows[0]!.state as string;

    const beforeEnrol = await startWait();
    await enrol(passwordArgs());
    assert.equal(await waitState(beforeEnrol.waitId), "cancelled");
    // A contact-code wrap is no last way to unlock, so its removal goes through.
    const contact = await ctx.addCodeKey("contact", 2);
    const contactWrap = await insertCodeWrap(contact.id, "contact_code");
    const beforeRemoval = await startWait();
    await remove(contactWrap);
    assert.equal(await waitState(beforeRemoval.waitId), "cancelled");
  });

  it("rolls a Home notice back with the transaction whose custody change failed", async () => {
    await assert.rejects(
      withExomemTransaction(async (tx) => {
        await queueTenantLockNotice(
          tx,
          {
            tenantId: LOCK_TEST_IDS.tenant,
            email: "lock-tests@example.com",
            timeZone: null,
            emailScheme: null,
          },
          { change: "wrap_added", dedupeKey: "rollback-test" }
        );
        throw new Error("force the custody change to roll back");
      }),
      /force the custody change/
    );
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_home_notices WHERE tenant_id = $1",
          [LOCK_TEST_IDS.tenant]
        )
      ).rows[0]!.n,
      0
    );
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind = 'tenant_lock_notice' AND tenant_id = $1",
          [LOCK_TEST_IDS.tenant]
        )
      ).rows[0]!.n,
      0
    );
  });

  it("dismisses a notice only for its owning tenant and leaves it out once seen", async () => {
    const inserted = await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_home_notices (tenant_id, change, dedupe_key)
       VALUES ($1, 'wrap_added', 'tenant_lock_notice:dismiss-test') RETURNING notice_id`,
      [LOCK_TEST_IDS.tenant]
    );
    const noticeId = inserted.rows[0]!.notice_id as string;
    const otherUser = randomUUID();
    const otherTenant = randomUUID();
    await ctx.pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [
      otherUser,
      "other-lock-tests@example.com",
    ]);
    await ctx.pool.query(
      "INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')",
      [otherTenant, otherUser]
    );

    await assert.rejects(dismissTenantLockHomeNotice({ tenantId: otherTenant }, noticeId), {
      code: "NOT_FOUND",
    });
    assert.equal(
      (
        await ctx.pool.query(
          "SELECT seen_at FROM exomem_tenant_lock_home_notices WHERE notice_id = $1",
          [noticeId]
        )
      ).rows[0]!.seen_at,
      null
    );
    assert.equal((await listTenantLockHomeNotices(LOCK_TEST_IDS.tenant)).length, 1);

    await dismissTenantLockHomeNotice({ tenantId: LOCK_TEST_IDS.tenant }, noticeId);
    assert.notEqual(
      (
        await ctx.pool.query(
          "SELECT seen_at FROM exomem_tenant_lock_home_notices WHERE notice_id = $1",
          [noticeId]
        )
      ).rows[0]!.seen_at,
      null
    );
    assert.deepEqual(await listTenantLockHomeNotices(LOCK_TEST_IDS.tenant), []);
  });

  it("lists notices newest first, filtered to the vocabulary and capped", async () => {
    for (let index = 0; index < TENANT_LOCK_HOME_NOTICE_LIMIT + 1; index += 1) {
      await ctx.pool.query(
        `INSERT INTO exomem_tenant_lock_home_notices (tenant_id, change, dedupe_key, retry_at, occurred_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          LOCK_TEST_IDS.tenant,
          index % 2 === 0 ? "wrap_added" : "wrap_removed",
          `tenant_lock_notice:ordered-${index}`,
          index === TENANT_LOCK_HOME_NOTICE_LIMIT ? new Date("2026-01-03T00:00:00Z") : null,
          new Date(Date.UTC(2026, 0, 1, 0, index)),
        ]
      );
    }

    const notices = await listTenantLockHomeNotices(LOCK_TEST_IDS.tenant);
    assert.equal(notices.length, TENANT_LOCK_HOME_NOTICE_LIMIT);
    assert.deepEqual(
      notices.map((notice) => notice.occurredAt),
      [...notices.map((notice) => notice.occurredAt)].sort().reverse()
    );
    assert.equal(notices[0]!.occurredAt, new Date(Date.UTC(2026, 0, 1, 0, 5)).toISOString());
    assert.equal(notices[0]!.retryAt, new Date("2026-01-03T00:00:00Z").toISOString());
    assert.equal(
      notices.every((notice) => notice.change.startsWith("wrap_")),
      true
    );

    await ctx.pool.query(
      `INSERT INTO exomem_tenant_lock_home_notices (tenant_id, change, dedupe_key, occurred_at)
       VALUES ($1, 'not_a_notice_change', 'tenant_lock_notice:unknown', '2026-01-02T00:00:00Z')`,
      [LOCK_TEST_IDS.tenant]
    );
    const filtered = await listTenantLockHomeNotices(LOCK_TEST_IDS.tenant);
    assert.equal(
      filtered.some((notice) => notice.change === "wrap_added"),
      true
    );
    assert.equal(
      filtered.some((notice) => !notice.change.startsWith("wrap_")),
      false
    );
  });
});
