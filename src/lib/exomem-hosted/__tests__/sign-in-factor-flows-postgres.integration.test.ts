import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { Secret, TOTP } from "otpauth";
import { applyMigrations } from "../../../../scripts/migrate";
import { checkAppInSession, confirmAuthenticatorApp, enrolAuthenticatorApp } from "../authenticator-app";
import { NO_KEYS_SIDE_RECORDS, type CodeKeyInput, type KeysSideRecords } from "../ceremony-proof";
import { changeCodeKeysFromHome } from "../code-keys";
import { codeChallengeMessage } from "../code-key-derivation";
import { admitInviteForBrowser } from "../invite-redemption";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { passEmailCheck, sendEmailCheck } from "../email-check";
import { requestExomemEmailChange } from "../email-change";
import {
  passkeyAuthenticationOptions,
  passkeyRegistrationOptions,
  registerPasskey,
  removePasskey,
  renamePasskey,
  signInWithPasskey,
} from "../passkeys";
import { recoverWithCode, recoveryChallenge } from "../recovery";
import { completeSecondStepWithApp, completeSecondStepWithPasskey, findPendingSignIn, openInvitationSecondStep } from "../second-step";
import { signInCodeForTokenDigest } from "../security";
import type { SignInFactorSettings } from "../sign-in-factor-settings";
import { totpSeedKeyRing } from "../sign-in-factor-settings";
import { SecondStepRequired, type FactorActor } from "../sign-in-factor-state";
import { mailboxProvenSession } from "./sign-in-factor-fixtures";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// The enrolment, mailbox-proof, second-step and recovery flows of decisions 5 to 8 and 13 against
// real PostgreSQL, through the library calls that the routes make, with a software authenticator
// standing in for the browser's WebAuthn and an app's TOTP codes computed from the enrolled secret.
process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 9).toString("base64url");

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const USER = "55555555-5555-4555-8555-555555555555";
const TENANT = "66666666-6666-4666-8666-666666666666";
const EMAIL = "flows-owner@example.com";
const ORIGIN = "https://example.test";
const SETTINGS_ON: SignInFactorSettings = {
  factorsOn: true,
  rpId: "example.test",
  expectedOrigins: [ORIGIN],
  passkeysOffered: true,
};
const SETTINGS_OFF: SignInFactorSettings = { ...SETTINGS_ON, factorsOn: false };
const RING = totpSeedKeyRing({ EXOMEM_TOTP_SEED_KEYS: `k1:${Buffer.alloc(32, 5).toString("base64url")}` });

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

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** A P-256 credential that answers WebAuthn as a browser would, with a counter it controls. */
class SoftwarePasskey {
  readonly credentialId = randomBytes(16);
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  counter = 0;
  userVerified = true;
  /** What the browser reports for `prf: {}` at registration; undefined when it says nothing. */
  prfEnabled: boolean | undefined = undefined;

  private authenticatorData(extra: Buffer, flags: number): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const rpIdHash = createHash("sha256").update(SETTINGS_ON.rpId!).digest();
    return Buffer.concat([rpIdHash, Buffer.from([flags]), counter, extra]);
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));
  }

  register(options: { challenge: string }) {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const cose = new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Uint8Array.from(Buffer.from(jwk.x!, "base64url"))],
      [-3, Uint8Array.from(Buffer.from(jwk.y!, "base64url"))],
    ]);
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([Buffer.alloc(16), idLength, this.credentialId, Buffer.from(isoCBOR.encode(cose as Map<number, number | Uint8Array>))]);
    // User present, user verified, attested credential data.
    const authData = this.authenticatorData(attested, 0x01 | (this.userVerified ? 0x04 : 0) | 0x40);
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, never>>([
        ["fmt", "none"],
        ["attStmt", new Map<string, never>()],
        ["authData", Uint8Array.from(authData)],
      ])
    );
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: "public-key" as const,
      clientExtensionResults: this.prfEnabled === undefined ? {} : { prf: { enabled: this.prfEnabled } },
      response: {
        clientDataJSON: b64url(this.clientData("webauthn.create", options.challenge)),
        attestationObject: b64url(attestationObject),
        transports: ["internal" as const],
      },
    };
  }

  assert(options: { challenge: string }, signingKey: KeyObject = this.keys.privateKey) {
    const authData = this.authenticatorData(Buffer.alloc(0), 0x01 | (this.userVerified ? 0x04 : 0));
    const clientData = this.clientData("webauthn.get", options.challenge);
    const signature = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientData).digest()]), signingKey);
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
    };
  }
}

/** The app's code at `offsetSteps` periods from now, from the secret the enrolment showed. */
function appCode(secretText: string, offsetSteps = 0): string {
  const totp = new TOTP({ secret: Secret.fromBase32(secretText), digits: 6, period: 30, algorithm: "SHA1" });
  return totp.generate({ timestamp: Date.now() + offsetSteps * 30_000 });
}

/** A code key pair as the client derives one from a typed code, here drawn at random. */
function codeKeyPair(kind: "recovery" | "contact", version = 1) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const input: CodeKeyInput = { kind, version, publicKey: raw.toString("hex") };
  return { input, sign: (tenantId: string, challenge: Buffer) => sign(null, codeChallengeMessage(tenantId, version, challenge), privateKey) };
}

describe("sign-in factor flows against real PostgreSQL", { skip: !DATABASE_URL }, () => {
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
    const schema = `sign_in_factor_flows_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(DATABASE_URL!);
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(DATABASE_URL!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString(), max: 8 });
    __setExomemSqlForTests(taggedSql(pool));
    __setExomemTransactionForTests(interactiveTransaction);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE TABLE exomem_users, users, exomem_sign_in_used_challenges, exomem_invites CASCADE");
    await pool.query("TRUNCATE TABLE exomem_rate_limit_buckets, exomem_email_outbox");
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, $2)", [USER, EMAIL]);
    await pool.query(
      `INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')`,
      [TENANT, USER]
    );
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool.end();
  });

  /** An owner session that signed in `minutesAgo` with `methods`. */
  async function ownerSession(methods: string[], minutesAgo = 0): Promise<FactorActor & { kind: "owner" }> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour', now() - $5 * interval '1 minute', $6::text[])
       RETURNING id`,
      [USER, TENANT, randomBytes(32), randomBytes(32), minutesAgo, methods]
    );
    return { kind: "owner", sessionId: rows[0]!.id, tenantId: TENANT, userId: USER, reviewer: false };
  }

  /** Enrols and confirms the app; returns its secret text for later codes. */
  async function addApp(actor: FactorActor, recoveryCodeKey: CodeKeyInput | null, settings = SETTINGS_ON) {
    const enrolled = await enrolAuthenticatorApp(actor, settings, RING);
    const confirmed = await confirmAuthenticatorApp(actor, { code: appCode(enrolled.secretText), recoveryCodeKey }, settings, RING);
    return { secretText: enrolled.secretText, ownerSession: confirmed.ownerSession };
  }

  /** The code the session's newest email check sent, as the mailbox would show it. */
  async function emailedCheckCode(): Promise<string> {
    const { rows } = await pool.query<{ code_digest: Buffer }>(
      "SELECT code_digest FROM exomem_session_email_checks ORDER BY created_at DESC LIMIT 1"
    );
    return signInCodeForTokenDigest(rows[0]!.code_digest, "email_check");
  }

  async function openPending(): Promise<Buffer> {
    const secret = randomBytes(32);
    const digest = createHash("sha256").update(secret).digest();
    await pool.query(
      `INSERT INTO exomem_sign_in_pending (secret_digest, tenant_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')`,
      [digest, TENANT]
    );
    return digest;
  }

  async function count(sql: string, values: unknown[] = []): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(sql, values);
    return rows[0]!.n;
  }

  describe("mailbox proof on an account without a factor (decision 8)", () => {
    it("refuses a first factor from a session older than 10 minutes until a passed email check, which authorises one change", async () => {
      const stale = await ownerSession(["email_code"], 11);
      const recovery = codeKeyPair("recovery");
      await assert.rejects(addApp(stale, recovery.input), { code: "MAILBOX_PROOF_REQUIRED" });
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_totp_authenticators WHERE confirmed_at IS NOT NULL"), 0);

      await sendEmailCheck(stale);
      await assert.rejects(passEmailCheck(stale, "000000"), { code: "FACTOR_REFUSED" });
      await passEmailCheck(stale, await emailedCheckCode());
      await changeCodeKeysFromHome(stale, { op: "add", key: codeKeyPair("contact").input }, { factorsOn: true, records: NO_KEYS_SIDE_RECORDS });
      await assert.rejects(
        changeCodeKeysFromHome(stale, { op: "add", key: recovery.input }, { factorsOn: true, records: NO_KEYS_SIDE_RECORDS }),
        { code: "MAILBOX_PROOF_REQUIRED" },
        "a passed check authorises one operation only"
      );
    });

    it("lets a fresh emailed-code sign-in authorise one code-key change and no email change", async () => {
      const fresh = await ownerSession(["email_code"]);
      await assert.rejects(
        requestExomemEmailChange({ id: fresh.sessionId, tenantId: TENANT, userId: USER, reviewerCredentialId: null }, "moved@example.com", {
          dispatchQueuedEmails: async () => {},
        }),
        { code: "MAILBOX_PROOF_REQUIRED" }
      );
      await changeCodeKeysFromHome(fresh, { op: "add", key: codeKeyPair("contact").input }, { factorsOn: true, records: NO_KEYS_SIDE_RECORDS });
      await assert.rejects(
        changeCodeKeysFromHome(fresh, { op: "add", key: codeKeyPair("recovery").input }, { factorsOn: true, records: NO_KEYS_SIDE_RECORDS }),
        { code: "MAILBOX_PROOF_REQUIRED" }
      );
    });

    it("lets a fresh invitation sign-in authorise a first factor", async () => {
      const invited = await ownerSession(["invitation"]);
      await addApp(invited, codeKeyPair("recovery").input);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_totp_authenticators WHERE confirmed_at IS NOT NULL"), 1);
    });

    it("needs no second proof for the authenticator app after a passkey registration, and saves the recovery code key with the first factor", async () => {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      await assert.rejects(
        registerPasskey(fresh, { response: passkey.register(await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON)), name: "Laptop", kind: "passkey", recoveryCodeKey: null }, SETTINGS_ON),
        { code: "RECOVERY_CODE_REQUIRED" }
      );
      const options = await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON);
      await registerPasskey(fresh, { response: passkey.register(options), name: "Laptop", kind: "passkey", recoveryCodeKey: codeKeyPair("recovery").input }, SETTINGS_ON);
      await addApp(fresh, null);
      const session = await pool.query("SELECT auth_methods, factor_checked_at FROM exomem_sessions WHERE id = $1", [fresh.sessionId]);
      assert.deepEqual(session.rows[0]!.auth_methods, ["email_code", "passkey", "totp"]);
      assert.notEqual(session.rows[0]!.factor_checked_at, null);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_code_keys WHERE kind = 'recovery' AND revoked_at IS NULL"), 1);
    });

    it("refuses to revoke the last recovery code key while a factor exists, replaces a key in one change, and refuses every change while the keys side's lock is on", async () => {
      const owner = await ownerSession(["email_code"]);
      await addApp(owner, codeKeyPair("recovery").input);
      const options = { factorsOn: true, records: NO_KEYS_SIDE_RECORDS };
      const original = await pool.query<{ id: string }>("SELECT id FROM exomem_code_keys WHERE kind = 'recovery'");
      await assert.rejects(changeCodeKeysFromHome(owner, { op: "revoke", codeKeyId: original.rows[0]!.id }, options), { code: "CODE_KEY_CHANGE_REFUSED" });

      const { codeKeyIds } = await changeCodeKeysFromHome(owner, { op: "replace", keys: [codeKeyPair("recovery", 2).input] }, options);
      const active = await pool.query("SELECT id, version FROM exomem_code_keys WHERE revoked_at IS NULL");
      assert.deepEqual(active.rows, [{ id: codeKeyIds[0], version: 2 }]);

      const locked: KeysSideRecords = { ...NO_KEYS_SIDE_RECORDS, lockOn: async () => true };
      await assert.rejects(
        changeCodeKeysFromHome(owner, { op: "add", key: codeKeyPair("contact", 3).input }, { factorsOn: true, records: locked }),
        { code: "CODE_KEY_CHANGE_REFUSED" }
      );
    });

    it("offers no first factor while the switch is off, and drops a pending email change when the first factor lands", async () => {
      const proven = await mailboxProvenSession(pool, { tenantId: TENANT, userId: USER }, 2);
      await requestExomemEmailChange(proven, "moved@example.com", { dispatchQueuedEmails: async () => {} });
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_email_changes"), 1);
      const actor: FactorActor = { kind: "owner", sessionId: proven.id, tenantId: TENANT, userId: USER, reviewer: false };
      await assert.rejects(enrolAuthenticatorApp(actor, SETTINGS_OFF, RING), { code: "NOT_FOUND" });
      await addApp(actor, codeKeyPair("recovery").input);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_email_changes"), 0);
    });
  });

  describe("the second step and replay (decisions 4 and 5)", () => {
    it("accepts an app code once: a concurrent replay, an older code and a used step are refused", async () => {
      const { secretText } = await addApp(await ownerSession(["email_code"]), codeKeyPair("recovery").input);
      const later = appCode(secretText, 1);
      const [first, second] = [await openPending(), await openPending()];
      const tries = await Promise.allSettled(
        [first, second].map((pending) =>
          completeSecondStepWithApp(pending, { code: later, deviceCookie: null, network: "203.0.113.9" }, RING, async () => null)
        )
      );
      assert.deepEqual(tries.map((outcome) => outcome.status).sort(), ["fulfilled", "rejected"]);
      const older = await openPending();
      await assert.rejects(
        completeSecondStepWithApp(older, { code: appCode(secretText), deviceCookie: null, network: "203.0.113.9" }, RING, async () => null),
        { code: "FACTOR_REFUSED" }
      );
      const sessions = await pool.query(
        "SELECT auth_methods FROM exomem_sessions WHERE 'totp' = ANY (auth_methods) AND authenticated_at > now() - interval '1 minute' AND factor_checked_at IS NOT NULL ORDER BY created_at"
      );
      assert.deepEqual(sessions.rows.at(-1)!.auth_methods, ["email_code", "totp"]);
    });

    it("spends the owner session's own budget of 10 on wrong app checks and spares the account's second-step budget", async () => {
      const owner = await ownerSession(["email_code"]);
      const { secretText } = await addApp(owner, codeKeyPair("recovery").input);
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await assert.rejects(checkAppInSession(owner, "000000", RING), { code: "FACTOR_REFUSED" });
      }
      await assert.rejects(checkAppInSession(owner, appCode(secretText, 1), RING), { code: "SESSION_CHECKS_SPENT" });
      const completed = await completeSecondStepWithApp(
        await openPending(),
        { code: appCode(secretText, 1), deviceCookie: null, network: "203.0.113.9" },
        RING,
        async () => null
      );
      assert.equal(completed.kind, "session");
    });

    it("refuses a used passkey challenge under concurrency and a backwards counter, and emails the owner once", async () => {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      await registerPasskey(
        fresh,
        { response: passkey.register(await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON)), name: "Laptop", kind: "passkey", recoveryCodeKey: codeKeyPair("recovery").input },
        SETTINGS_ON
      );
      passkey.counter = 5;
      const response = passkey.assert(await passkeyAuthenticationOptions({ purpose: "sign_in" }, SETTINGS_ON));
      const races = await Promise.allSettled([signInWithPasskey(response, SETTINGS_ON), signInWithPasskey(response, SETTINGS_ON)]);
      assert.deepEqual(races.map((outcome) => outcome.status).sort(), ["fulfilled", "rejected"]);

      passkey.counter = 3;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const backwards = passkey.assert(await passkeyAuthenticationOptions({ purpose: "sign_in" }, SETTINGS_ON));
        await assert.rejects(signInWithPasskey(backwards, SETTINGS_ON), { code: "FACTOR_REFUSED" });
      }
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind = 'sign_in_factor_notice' AND dedupe_key LIKE '%:counter_refused:%'"),
        1
      );
    });

    it("stores a key's verification and PRF answer, refuses it alone without verification, completes the second step with it, then renames and removes it softly", async () => {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      // A security key without user verification: it registers, and serves only as a second step.
      passkey.userVerified = false;
      passkey.prfEnabled = false;
      const { passkeyId } = await registerPasskey(
        fresh,
        { response: passkey.register(await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON)), name: "Laptop", kind: "passkey", recoveryCodeKey: codeKeyPair("recovery").input },
        SETTINGS_ON
      );
      const stored = await pool.query("SELECT user_verified, prf_enabled FROM exomem_passkeys WHERE id = $1", [passkeyId]);
      assert.deepEqual(stored.rows[0], { user_verified: false, prf_enabled: "no" });
      passkey.counter = 1;
      const alone = passkey.assert(await passkeyAuthenticationOptions({ purpose: "sign_in" }, SETTINGS_ON));
      await assert.rejects(signInWithPasskey(alone, SETTINGS_ON), { code: "FACTOR_REFUSED" });

      const pendingDigest = await openPending();
      const { pendingId } = await findPendingSignIn(pendingDigest);
      passkey.counter = 2;
      const response = passkey.assert(await passkeyAuthenticationOptions({ purpose: "second_step", pendingId, tenantId: TENANT }, SETTINGS_ON));
      const completed = await completeSecondStepWithPasskey(pendingDigest, response, SETTINGS_OFF, async () => null);
      assert.equal(completed.kind, "session");

      await renamePasskey(fresh, passkeyId, "Work laptop");
      await removePasskey(fresh, passkeyId, SETTINGS_ON);
      const row = await pool.query("SELECT name, revoked_at IS NOT NULL AS revoked, revoked_cause FROM exomem_passkeys WHERE id = $1", [passkeyId]);
      assert.deepEqual(row.rows[0], { name: "Work laptop", revoked: true, revoked_cause: "owner" });
    });

    it("locks the app at 100 consecutive misses, keeps it a factor, and emails the owner once", async () => {
      const owner = await ownerSession(["email_code"]);
      await addApp(owner, codeKeyPair("recovery").input);
      await pool.query("UPDATE exomem_totp_authenticators SET consecutive_misses = 99");
      await assert.rejects(checkAppInSession(owner, "000000", RING), { code: "FACTOR_REFUSED" });
      await assert.rejects(checkAppInSession(owner, "000000", RING), { code: "AUTHENTICATOR_LOCKED" });
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_totp_authenticators WHERE locked_at IS NOT NULL"), 1);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_email_outbox WHERE dedupe_key LIKE '%:app_locked:%'"), 1);
      await assert.rejects(ownerSession(["email_code"]), { code: "23514", constraint: "exomem_sessions_second_factor" });
    });

    it("keeps an invitation unused through a wrong code, and admits it in the transaction that completes the step", async () => {
      const { secretText } = await addApp(await ownerSession(["email_code"]), codeKeyPair("recovery").input);
      // An owner who has not finished checkout may redeem an invitation for the same account.
      await pool.query(
        `INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state, capabilities, resource_limits)
         VALUES ($1, 'paddle', 'awaiting_checkout', 'provisioning', '[]', '{}')`,
        [TENANT]
      );
      await pool.query("DELETE FROM exomem_cloud_capacity");
      await pool.query("INSERT INTO exomem_cloud_capacity (node, cell_slots, observed_at) VALUES ('flows-node', 10, now())");
      const inviteDigest = randomBytes(32);
      await pool.query(
        `INSERT INTO exomem_invites (
           token_digest, email_normalized, entitlement_source, entitlement_capabilities,
           entitlement_limits, created_by_principal_digest, expires_at
         ) VALUES ($1, $2, 'complimentary', '["capture","recall"]'::jsonb, '{}'::jsonb, $3, now() + interval '1 day')`,
        [inviteDigest, EMAIL, randomBytes(32)]
      );
      await assert.rejects(
        admitInviteForBrowser({ inviteDigest, oauth: null, options: { monthlyUpdateEmail: false } }),
        (error) => error instanceof SecondStepRequired
      );
      const pendingDigest = randomBytes(32);
      await openInvitationSecondStep({ tenantId: TENANT, inviteDigest, formNonce: null, pendingDigest });
      const admit = (input: Parameters<Parameters<typeof completeSecondStepWithApp>[3]>[0]) =>
        admitInviteForBrowser({ inviteDigest: input.inviteDigest, oauth: null, options: { monthlyUpdateEmail: false, ownerFactorCheck: input.ownerFactorCheck } });
      const unused = "SELECT count(*)::int AS n FROM exomem_invites WHERE token_digest = $1 AND consumed_at IS NULL";

      await assert.rejects(
        completeSecondStepWithApp(pendingDigest, { code: "000000", deviceCookie: null, network: "203.0.113.9" }, RING, admit),
        { code: "FACTOR_REFUSED" }
      );
      assert.equal(await count(unused, [inviteDigest]), 1);

      const completed = await completeSecondStepWithApp(
        pendingDigest,
        { code: appCode(secretText, 1), deviceCookie: null, network: "203.0.113.9" },
        RING,
        admit
      );
      assert.equal(completed.kind, "invitation");
      assert.equal(await count(unused, [inviteDigest]), 0);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_sign_in_pending"), 0);
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_sessions WHERE auth_methods = ARRAY['invitation', 'totp']::text[] AND revoked_at IS NULL"),
        1
      );
    });
  });

  describe("recovery (decision 7)", () => {
    let appSecret = "";
    async function accountWithFactorAndGrant() {
      const recovery = codeKeyPair("recovery");
      const owner = await ownerSession(["email_code"]);
      appSecret = (await addApp(owner, recovery.input)).secretText;
      const client = await pool.query<{ id: string }>("SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'");
      const grant = await pool.query<{ id: string }>(
        `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes)
         VALUES ($1, $2, $3, 'https://example.test/mcp', ARRAY['exomem.read']) RETURNING id`,
        [USER, TENANT, client.rows[0]!.id]
      );
      await pool.query(
        "INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at) VALUES ($1, $2, now() + interval '1 day')",
        [grant.rows[0]!.id, client.rows[0]!.id]
      );
      return { recovery, owner };
    }

    async function recover(recovery: ReturnType<typeof codeKeyPair>) {
      const pending = await openPending();
      const challenge = await recoveryChallenge(pending);
      return recoverWithCode(pending, {
        codeKeyId: challenge.codeKeys[0]!.id,
        signature: recovery.sign(TENANT, Buffer.from(challenge.challenge, "hex")),
        deviceCookie: null,
        network: "203.0.113.9",
      });
    }

    it("revokes every grant, session and factor, refuses owner sessions and the account's tokens until a new factor, and ends with an owner session", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      await assert.rejects(
        recoverWithCode(await openPending(), { codeKeyId: randomUUID(), signature: randomBytes(64), deviceCookie: null, network: "203.0.113.9" }),
        { code: "FACTOR_REFUSED" }
      );
      const recovered = await recover(recovery);

      const state = await pool.query(
        `SELECT
           (SELECT count(*)::int FROM exomem_oauth_grants WHERE revoked_at IS NULL) AS live_grants,
           (SELECT count(*)::int FROM exomem_oauth_token_families WHERE revoked_at IS NULL) AS live_families,
           (SELECT count(*)::int FROM exomem_sessions WHERE revoked_at IS NULL) AS live_sessions,
           (SELECT count(*)::int FROM exomem_totp_authenticators WHERE removed_at IS NULL) AS apps,
           (SELECT exomem_cloud_tenant_access_allowed($1, $2)) AS tokens_allowed`,
        [TENANT, USER]
      );
      assert.deepEqual(state.rows[0], { live_grants: 0, live_families: 0, live_sessions: 0, apps: 0, tokens_allowed: false });
      await assert.rejects(ownerSession(["email_code", "totp"]), { code: "23514", constraint: "exomem_sessions_second_factor" });

      const actor: FactorActor = { kind: "recovery", recoverySessionId: recovered.recovery.recoverySessionId, tenantId: TENANT };
      const { ownerSession: finished } = await addApp(actor, null, SETTINGS_OFF);
      assert.ok(finished, "the completing enrolment returns the new owner session");
      const after = await pool.query(
        `SELECT
           (SELECT factors_pending_since FROM exomem_tenants WHERE id = $1) AS pending,
           (SELECT auth_methods FROM exomem_sessions WHERE id = $3) AS methods,
           (SELECT revoked_at IS NOT NULL FROM exomem_recovery_sessions WHERE id = $4) AS recovery_ended,
           (SELECT exomem_cloud_tenant_access_allowed($1, $2)) AS tokens_allowed`,
        [TENANT, USER, finished.sessionId, recovered.recovery.recoverySessionId]
      );
      assert.deepEqual(after.rows[0], {
        pending: null,
        methods: ["email_code", "code_key", "totp"],
        recovery_ended: true,
        tokens_allowed: true,
      });
    });

    it("leaves no owner session from a second step that races a recovery", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      const signIn = await openPending();
      const racing = await Promise.allSettled([
        completeSecondStepWithApp(signIn, { code: appCode(appSecret, 1), deviceCookie: null, network: "203.0.113.9" }, RING, async () => null),
        recover(recovery),
      ]);
      assert.equal(racing[1]!.status, "fulfilled");
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_sessions WHERE revoked_at IS NULL"), 0);
    });

    it("drops a pending email change at recovery", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      await pool.query(
        `INSERT INTO exomem_email_changes (tenant_id, original_email, proposed_email, confirmation_digest, cancellation_digest, expires_at)
         VALUES ($1, $2, 'moved@example.com', $3, $4, now() + interval '1 hour')`,
        [TENANT, EMAIL, randomBytes(32), randomBytes(32)]
      );
      await recover(recovery);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_email_changes"), 0);
    });

    it("refuses enrolment in a recovery session without a code-key signature while a code key is active, or without a mailbox proof", async () => {
      await accountWithFactorAndGrant();
      await pool.query("UPDATE exomem_tenants SET factors_pending_since = now() WHERE id = $1", [TENANT]);
      const emailedOnly = await pool.query<{ id: string }>(
        `INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, auth_methods, expires_at)
         VALUES ($1, $2, $3, ARRAY['email_code'], now() + interval '1 hour') RETURNING id`,
        [TENANT, randomBytes(32), randomBytes(32)]
      );
      await pool.query("UPDATE exomem_totp_authenticators SET removed_at = now() WHERE tenant_id = $1", [TENANT]);
      const actor: FactorActor = { kind: "recovery", recoverySessionId: emailedOnly.rows[0]!.id, tenantId: TENANT };
      await assert.rejects(addApp(actor, null), { code: "FACTOR_CHECK_REQUIRED" });

      const stale = await pool.query<{ id: string }>(
        `INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, auth_methods, expires_at, created_at)
         VALUES ($1, $2, $3, ARRAY['email_code', 'code_key'], now() + interval '1 hour', now() - interval '11 minutes') RETURNING id`,
        [TENANT, randomBytes(32), randomBytes(32)]
      );
      await assert.rejects(
        addApp({ kind: "recovery", recoverySessionId: stale.rows[0]!.id, tenantId: TENANT }, null),
        { code: "MAILBOX_PROOF_REQUIRED" }
      );
      assert.notEqual(
        (await pool.query("SELECT factors_pending_since FROM exomem_tenants WHERE id = $1", [TENANT])).rows[0]!.factors_pending_since,
        null
      );
    });

    it("serialises two recovery enrolments that each add a factor and insert a session, without a deadlock", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      const first = await recover(recovery);
      // A second recovery session of the same account, as a second browser would hold.
      const second = await pool.query<{ id: string }>(
        `INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, auth_methods, expires_at)
         VALUES ($1, $2, $3, ARRAY['email_code', 'code_key'], now() + interval '1 hour') RETURNING id`,
        [TENANT, randomBytes(32), randomBytes(32)]
      );
      const appActor: FactorActor = { kind: "recovery", recoverySessionId: first.recovery.recoverySessionId, tenantId: TENANT };
      const passkeyActor: FactorActor = { kind: "recovery", recoverySessionId: second.rows[0]!.id, tenantId: TENANT };
      const enrolled = await enrolAuthenticatorApp(appActor, SETTINGS_ON, RING);
      const passkey = new SoftwarePasskey();
      const registration = passkey.register(await passkeyRegistrationOptions(passkeyActor, "passkey", SETTINGS_ON));
      const outcomes = await Promise.allSettled([
        confirmAuthenticatorApp(appActor, { code: appCode(enrolled.secretText), recoveryCodeKey: null }, SETTINGS_ON, RING),
        registerPasskey(passkeyActor, { response: registration, name: "Laptop", kind: "passkey", recoveryCodeKey: null }, SETTINGS_ON),
      ]);
      // Each takes the tenant row first, so the second waits, then finds enrolment no longer pending
      // and refuses its recovery session; without that order the two would deadlock (40P01).
      assert.deepEqual(
        outcomes.map((outcome) => (outcome.status === "rejected" ? (outcome.reason as { code?: string }).code : "ok")).sort(),
        ["RECOVERY_SESSION_INVALID", "ok"]
      );
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_sessions WHERE revoked_at IS NULL"), 1);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_tenants WHERE factors_pending_since IS NOT NULL"), 0);
    });
  });
});
