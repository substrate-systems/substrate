import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { Secret, TOTP } from "otpauth";
import { applyMigrations } from "../../../../scripts/migrate";
import { redeemSignInCode } from "../access";
import { checkAppInSession, enrolAuthenticatorApp } from "../authenticator-app";
import { NO_KEYS_SIDE_RECORDS, type CodeKeyInput, type KeysSideRecords } from "../ceremony-proof";
import { findCloudOAuthAccessToken } from "../cloud-oauth";
import { findCloudServiceCredential } from "../cloud-service-credentials";
import { changeCodeKeysFromHome } from "../code-keys";
import { finishRecoveryFirst } from "../consent-view";
import { codeChallengeMessage } from "../code-key-derivation";
import { admitInviteForBrowser } from "../invite-redemption";
import {
  __setExomemSqlForTests,
  __setExomemTransactionForTests,
  claimMagicLinkDelivery,
  createMagicAccessToken,
  markMagicLinkDeliverySent,
  type ExomemSql,
} from "../db";
import { passEmailCheck, sendEmailCheck } from "../email-check";
import { completeExomemEmailChange, requestExomemEmailChange } from "../email-change";
import {
  passkeyAuthenticationOptions,
  passkeyRegistrationOptions,
  registerPasskey,
  renamePasskey,
  signInWithPasskey,
} from "../passkeys";
import { clientNetworkKey } from "../oauth-http";
import {
  attachExistingOwnerAuthorizationAtomic,
  issueOAuthTokensFromCodeAtomic,
} from "../oauth-store";
import { SIGN_IN_RESET_BLOCK_MS } from "../../exomem/access-limits";
import { recordBrowserSignIn, type SigningInBrowser } from "../recorded-browsers";
import { recoverWithCode, recoveryChallenge } from "../recovery";
import {
  acknowledgeRecovery,
  dismissFactorRecommendation,
  readSecurityCard,
} from "../security-card";
import { drainExomemEmailOutbox } from "../email-outbox";
import {
  completeSecondStepWithApp,
  completeSecondStepWithPasskey,
  findPendingSignIn,
  openInvitationSecondStep,
} from "../second-step";
import { RECOVERY_SESSION_COOKIE, SESSION_COOKIE } from "../renamed-cookies";
import {
  generateExternalToken,
  digestSecret,
  signInCodeForTokenDigest,
  tokenDigest,
} from "../security";
import { EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "../rate-limit";
import { mintSignInDeviceCookie } from "../sign-in-device";
import { resolveFactorActor } from "../sign-in-factor-cookies";
import type { SignInFactorSettings } from "../sign-in-factor-settings";
import {
  allowSignInReset,
  cancelResetByAppCode,
  cancelResetByCodeKey,
  finishSignInReset,
  readStepReset,
  resetCancelCodeChallenge,
  startSignInReset,
  sweepSignInResets,
} from "../sign-in-reset";
import { signInFactorSettingsFor, totpSeedKeyRing } from "../sign-in-factor-settings";
import { SecondStepRequired, type FactorActor } from "../sign-in-factor-state";
import * as keysSide from "../sign-in-factors";
import { unlockSignInCodes } from "../sign-in-unlock";
import { mailboxProvenSession } from "./sign-in-factor-fixtures";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import { testBrowser } from "./signing-in-browser";

// The enrolment, mailbox-proof, second-step and recovery flows of decisions 5 to 8 and 13 against
// real PostgreSQL, through the library calls that the routes make, with a software authenticator
// standing in for the browser's WebAuthn and an app's TOTP codes computed from the enrolled secret.
process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 9).toString("base64url");
// The keys side's own checkTotp reads its ring from the environment.
process.env.EXOMEM_TOTP_SEED_KEYS = `k1:${Buffer.alloc(32, 5).toString("base64url")}`;

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const USER = "55555555-5555-4555-8555-555555555555";
const TENANT = "66666666-6666-4666-8666-666666666666";
const EMAIL = "flows-owner@example.com";
const ORIGIN = "https://example.test";
const SETTINGS_ON: SignInFactorSettings = {
  factorsOn: true,
  passkeySignIn: true,
  resetOn: false,
  rpId: "example.test",
  expectedOrigins: [ORIGIN],
  passkeysOffered: true,
};
const SETTINGS_OFF: SignInFactorSettings = {
  ...SETTINGS_ON,
  factorsOn: false,
  passkeySignIn: false,
};
const RING = totpSeedKeyRing();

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
    const attested = Buffer.concat([
      Buffer.alloc(16),
      idLength,
      this.credentialId,
      Buffer.from(isoCBOR.encode(cose as Map<number, number | Uint8Array>)),
    ]);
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
      clientExtensionResults:
        this.prfEnabled === undefined ? {} : { prf: { enabled: this.prfEnabled } },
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
    const signature = sign(
      "sha256",
      Buffer.concat([authData, createHash("sha256").update(clientData).digest()]),
      signingKey
    );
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
  const totp = new TOTP({
    secret: Secret.fromBase32(secretText),
    digits: 6,
    period: 30,
    algorithm: "SHA1",
  });
  return totp.generate({ timestamp: Date.now() + offsetSteps * 30_000 });
}

/** A code key pair as the client derives one from a typed code, here drawn at random. */
function codeKeyPair(kind: "recovery" | "contact", version = 1) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const input: CodeKeyInput = { kind, version, publicKey: raw.toString("hex") };
  return {
    input,
    sign: (tenantId: string, challenge: Buffer) =>
      sign(null, codeChallengeMessage(tenantId, version, challenge), privateKey),
  };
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

  /** Resolves once a statement carrying `fragment` waits on a lock, asked from the pool. */
  async function waitUntilBlocked(fragment: string): Promise<void> {
    for (let waited = 0; ; waited += 1) {
      const { rows } = await pool.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
        [`%${fragment}%`]
      );
      if (rows[0]!.n > 0) return;
      assert.ok(waited < 1000, `${fragment} waits on a lock`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  beforeEach(async () => {
    await pool.query(
      "TRUNCATE TABLE exomem_users, users, exomem_sign_in_used_challenges, exomem_invites CASCADE"
    );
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
  async function ownerSession(
    methods: string[],
    minutesAgo = 0
  ): Promise<FactorActor & { kind: "owner" }> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour', now() - $5 * interval '1 minute', $6::text[])
       RETURNING id`,
      [USER, TENANT, randomBytes(32), randomBytes(32), minutesAgo, methods]
    );
    return {
      kind: "owner",
      sessionId: rows[0]!.id,
      tenantId: TENANT,
      userId: USER,
      reviewer: false,
    };
  }

  /** Enrols and confirms the app; returns its secret text for later codes. */
  async function addApp(
    actor: FactorActor,
    recoveryCodeKey: CodeKeyInput | null,
    settings = SETTINGS_ON
  ) {
    const enrolled = await enrolAuthenticatorApp(actor, settings, RING);
    const confirmed = await keysSide.confirmAuthenticatorApp(
      actor,
      {
        code: appCode(enrolled.secretText),
        authenticatorId: enrolled.authenticatorId,
        recoveryCodeKey,
        proof: null,
      },
      settings,
      RING
    );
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

  /** A delivered sign-in email for the owner, redeemed with its code in the window that asked. */
  async function redeemEmailedCode(browser = testBrowser()): Promise<{
    code: string;
    outcome: Awaited<ReturnType<typeof redeemSignInCode>>;
  }> {
    const challenge = generateExternalToken();
    const digest = randomBytes(32);
    const created = await createMagicAccessToken({
      emailNormalized: EMAIL,
      tokenDigest: digest,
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
    const code = signInCodeForTokenDigest(digest);
    return {
      code,
      outcome: await redeemSignInCode({
        code,
        browserChallenge: challenge,
        network: randomUUID(),
        browser,
      }),
    };
  }

  /** A live invitation for the owner on an account that has not finished checkout, which an invitation may reach. */
  async function ownerInvitation(): Promise<Buffer> {
    await pool.query(
      `INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state, capabilities, resource_limits)
       VALUES ($1, 'paddle', 'awaiting_checkout', 'provisioning', '[]', '{}') ON CONFLICT (tenant_id) DO NOTHING`,
      [TENANT]
    );
    await pool.query("DELETE FROM exomem_cloud_capacity");
    await pool.query(
      "INSERT INTO exomem_cloud_capacity (node, cell_slots, observed_at) VALUES ('flows-node', 10, now())"
    );
    const inviteDigest = randomBytes(32);
    await pool.query(
      `INSERT INTO exomem_invites (
         token_digest, email_normalized, entitlement_source, entitlement_capabilities,
         entitlement_limits, created_by_principal_digest, expires_at
       ) VALUES ($1, $2, 'complimentary', '["capture","recall"]'::jsonb, '{}'::jsonb, $3, now() + interval '1 day')`,
      [inviteDigest, EMAIL, randomBytes(32)]
    );
    return inviteDigest;
  }

  const liveOwnerSessions =
    "SELECT count(*)::int AS n FROM exomem_sessions WHERE revoked_at IS NULL";

  describe("mailbox proof on an account without a factor (decision 8)", () => {
    it("refuses a first factor from a session older than 10 minutes until a passed email check, which authorises one change", async () => {
      const stale = await ownerSession(["email_code"], 11);
      const recovery = codeKeyPair("recovery");
      await assert.rejects(addApp(stale, recovery.input), { code: "MAILBOX_PROOF_REQUIRED" });
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_totp_authenticators WHERE confirmed_at IS NOT NULL"
        ),
        0
      );

      await sendEmailCheck(stale);
      await assert.rejects(passEmailCheck(stale, "000000"), { code: "FACTOR_REFUSED" });
      await passEmailCheck(stale, await emailedCheckCode());
      await changeCodeKeysFromHome(
        stale,
        { op: "add", key: codeKeyPair("contact").input },
        { factorsOn: true, records: NO_KEYS_SIDE_RECORDS }
      );
      await assert.rejects(
        changeCodeKeysFromHome(
          stale,
          { op: "add", key: recovery.input },
          { factorsOn: true, records: NO_KEYS_SIDE_RECORDS }
        ),
        { code: "MAILBOX_PROOF_REQUIRED" },
        "a passed check authorises one operation only"
      );
    });

    it("lets a fresh emailed-code sign-in authorise one code-key change and no email change", async () => {
      const fresh = await ownerSession(["email_code"]);
      await assert.rejects(
        requestExomemEmailChange(
          { id: fresh.sessionId, tenantId: TENANT, userId: USER, reviewerCredentialId: null },
          "moved@example.com",
          {
            dispatchQueuedEmails: async () => {},
          }
        ),
        { code: "MAILBOX_PROOF_REQUIRED" }
      );
      await changeCodeKeysFromHome(
        fresh,
        { op: "add", key: codeKeyPair("contact").input },
        { factorsOn: true, records: NO_KEYS_SIDE_RECORDS }
      );
      await assert.rejects(
        changeCodeKeysFromHome(
          fresh,
          { op: "add", key: codeKeyPair("recovery").input },
          { factorsOn: true, records: NO_KEYS_SIDE_RECORDS }
        ),
        { code: "MAILBOX_PROOF_REQUIRED" }
      );
    });

    it("lets a fresh invitation sign-in authorise a first factor", async () => {
      const invited = await ownerSession(["invitation"]);
      await addApp(invited, codeKeyPair("recovery").input);
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_totp_authenticators WHERE confirmed_at IS NOT NULL"
        ),
        1
      );
    });

    it("needs no second proof for the authenticator app after a passkey registration, and saves the recovery code key with the first factor", async () => {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      await assert.rejects(
        registerPasskey(
          fresh,
          {
            response: passkey.register(
              await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON)
            ),
            name: "Laptop",
            kind: "passkey",
            recoveryCodeKey: null,
          },
          SETTINGS_ON
        ),
        { code: "RECOVERY_CODE_REQUIRED" }
      );
      const options = await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON);
      await registerPasskey(
        fresh,
        {
          response: passkey.register(options),
          name: "Laptop",
          kind: "passkey",
          recoveryCodeKey: codeKeyPair("recovery").input,
        },
        SETTINGS_ON
      );
      await addApp(fresh, null);
      const session = await pool.query(
        "SELECT auth_methods, factor_checked_at FROM exomem_sessions WHERE id = $1",
        [fresh.sessionId]
      );
      assert.deepEqual(session.rows[0]!.auth_methods, ["email_code", "passkey", "totp"]);
      assert.notEqual(session.rows[0]!.factor_checked_at, null);
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_code_keys WHERE kind = 'recovery' AND revoked_at IS NULL"
        ),
        1
      );
    });

    it("refuses to revoke the last recovery code key while a factor exists, replaces a key in one change, and refuses every change while the keys side's lock is on", async () => {
      const owner = await ownerSession(["email_code"]);
      await addApp(owner, codeKeyPair("recovery").input);
      const options = { factorsOn: true, records: NO_KEYS_SIDE_RECORDS };
      const original = await pool.query<{ id: string }>(
        "SELECT id FROM exomem_code_keys WHERE kind = 'recovery'"
      );
      await assert.rejects(
        changeCodeKeysFromHome(owner, { op: "revoke", codeKeyId: original.rows[0]!.id }, options),
        { code: "CODE_KEY_CHANGE_REFUSED" }
      );

      const { codeKeyIds } = await changeCodeKeysFromHome(
        owner,
        { op: "replace", keys: [codeKeyPair("recovery", 2).input] },
        options
      );
      const active = await pool.query(
        "SELECT id, version FROM exomem_code_keys WHERE revoked_at IS NULL"
      );
      assert.deepEqual(active.rows, [{ id: codeKeyIds[0], version: 2 }]);

      const locked: KeysSideRecords = { ...NO_KEYS_SIDE_RECORDS, lockOn: async () => true };
      await assert.rejects(
        changeCodeKeysFromHome(
          owner,
          { op: "add", key: codeKeyPair("contact", 3).input },
          { factorsOn: true, records: locked }
        ),
        { code: "CODE_KEY_CHANGE_REFUSED" }
      );
    });

    it("offers no first factor while the switch is off, and drops a pending email change when the first factor lands", async () => {
      const proven = await mailboxProvenSession(pool, { tenantId: TENANT, userId: USER }, 2);
      await requestExomemEmailChange(proven, "moved@example.com", {
        dispatchQueuedEmails: async () => {},
      });
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_email_changes"), 1);
      const actor: FactorActor = {
        kind: "owner",
        sessionId: proven.id,
        tenantId: TENANT,
        userId: USER,
        reviewer: false,
      };
      const named = (tenantId: string) =>
        signInFactorSettingsFor(TENANT, {
          EXOMEM_PUBLIC_BASE_URL: "https://example.com",
          EXOMEM_SIGN_IN_FACTORS: tenantId,
        });
      for (const settings of [SETTINGS_OFF, named(randomUUID())]) {
        await assert.rejects(enrolAuthenticatorApp(actor, settings, RING), { code: "NOT_FOUND" });
      }
      await enrolAuthenticatorApp(actor, named(TENANT), RING);
      await addApp(actor, codeKeyPair("recovery").input);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_email_changes"), 0);
    });
  });

  describe("the owner sessions around a first factor", () => {
    const resource = "https://example.test/mcp";
    const redirectUri = "http://127.0.0.1/callback";

    before(() => {
      process.env.EXOMEM_CLOUD_MCP_URL = resource;
      process.env.EXOMEM_CLOUD_MCP_PATH = "/mcp";
    });

    after(() => {
      delete process.env.EXOMEM_CLOUD_MCP_URL;
      delete process.env.EXOMEM_CLOUD_MCP_PATH;
    });

    beforeEach(async () => {
      await pool.query(
        `INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state)
         VALUES ($1, 'complimentary', 'active', 'active')`,
        [TENANT]
      );
      await pool.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('flowscellccccccc', $1, 'running')",
        [TENANT]
      );
    });

    /** An app's authorization that waits for the owner's consent. */
    async function pendingConsent(): Promise<{ transactionDigest: Buffer; pkceChallenge: string }> {
      const transactionDigest = randomBytes(32);
      const pkceChallenge = b64url(randomBytes(32));
      await pool.query(
        `INSERT INTO exomem_oauth_authorization_transactions (
           transaction_digest, client_id, redirect_uri, resource, requested_scopes, state_digest,
           state_envelope, form_nonce_digest, continuation_binding, pkce_challenge, expires_at
         ) SELECT $1, id, $2, $3, ARRAY['exomem.read', 'offline_access'], $4, '{}'::jsonb, $5, $6, $7, now() + interval '10 minutes'
           FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'`,
        [
          transactionDigest,
          redirectUri,
          resource,
          randomBytes(32),
          randomBytes(32),
          randomBytes(32),
          pkceChallenge,
        ]
      );
      return { transactionDigest, pkceChallenge };
    }

    async function consent(
      actor: FactorActor & { kind: "owner" },
      waiting?: Awaited<ReturnType<typeof pendingConsent>>
    ) {
      const { transactionDigest, pkceChallenge } = waiting ?? (await pendingConsent());
      const codeDigest = randomBytes(32);
      const attached = await attachExistingOwnerAuthorizationAtomic({
        sessionId: actor.sessionId,
        transactionDigest,
        codeDigest,
        codeExpiresAt: new Date(Date.now() + 60_000),
      });
      return { attached, codeDigest, pkceChallenge };
    }

    const exchange = (
      code: { codeDigest: Buffer; pkceChallenge: string },
      accessDigest = randomBytes(32)
    ) =>
      issueOAuthTokensFromCodeAtomic({
        codeDigest: code.codeDigest,
        clientId: "exomem-cloud-cli",
        redirectUri,
        resource,
        pkceChallenge: code.pkceChallenge,
        refreshDigest: randomBytes(32),
        accessDigest,
        accessExpiresAt: new Date(Date.now() + 60_000),
      });

    async function addPasskey(
      actor: FactorActor,
      recoveryCodeKey: CodeKeyInput | null,
      passkey = new SoftwarePasskey()
    ) {
      const options = await passkeyRegistrationOptions(actor, "passkey", SETTINGS_ON);
      return registerPasskey(
        actor,
        { response: passkey.register(options), name: "Laptop", kind: "passkey", recoveryCodeKey },
        SETTINGS_ON
      );
    }

    const live = async (actor: FactorActor & { kind: "owner" }) =>
      (await count(
        "SELECT count(*)::int AS n FROM exomem_sessions WHERE id = $1 AND revoked_at IS NULL",
        [actor.sessionId]
      )) === 1;

    for (const [name, add] of [
      ["passkey", addPasskey],
      ["authenticator app", addApp],
    ] as const) {
      it(`keeps only the current session when the first factor is the ${name}, and ends authorizations no app has exchanged`, async () => {
        const current = await ownerSession(["email_code"]);
        const other = await ownerSession(["email_code"]);
        const connectedAccess = randomBytes(32);
        assert.ok(
          await exchange(await consent(other), connectedAccess),
          "an app the other session connected earlier"
        );
        const otherCode = await consent(other);
        const currentCode = await consent(current);
        assert.ok(otherCode.attached && currentCode.attached);

        await add(current, codeKeyPair("recovery").input);

        assert.deepEqual([await live(current), await live(other)], [true, false]);
        assert.equal((await consent(other)).attached, null, "an ended session approves nothing");
        assert.equal(
          await exchange(otherCode),
          null,
          "an ended session's authorization does not complete"
        );
        assert.equal(
          await exchange(currentCode),
          null,
          "nor does one the current session approved before"
        );
        assert.ok(
          await exchange(await consent(current)),
          "the current session approves the app again"
        );
        assert.ok(
          await findCloudOAuthAccessToken(connectedAccess, [resource]),
          "a connected app stays connected"
        );
      });
    }

    it("keeps only the session that adds a factor after the owner removes the last one", async () => {
      const original = await ownerSession(["email_code"]);
      const { passkeyId } = await addPasskey(original, codeKeyPair("recovery").input);
      await keysSide.removePasskey(original, passkeyId, { proof: null });
      const current = await ownerSession(["email_code"]);
      assert.ok(await live(original));

      await addApp(current, null);

      assert.deepEqual([await live(current), await live(original)], [true, false]);
    });

    it("ends an authorization whose code expires while its exchange waits", async () => {
      const current = await ownerSession(["email_code"]);
      const code = await consent(current);
      const holder = await pool.connect();
      let waiting: ReturnType<typeof exchange> | undefined;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock(hashtext('exomem-hosted-alpha-cohort'))");
        waiting = exchange(code);
        await waitUntilBlocked("exomem-hosted-alpha-cohort");
        const expired = await pool.query(
          "UPDATE exomem_oauth_authorization_codes SET expires_at = clock_timestamp() WHERE code_digest = $1 AND consumed_at IS NULL",
          [code.codeDigest]
        );
        assert.equal(expired.rowCount, 1);
        await addPasskey(current, codeKeyPair("recovery").input);
        await holder.query("COMMIT");
        assert.equal(await waiting, null);
      } finally {
        // Closing the connection frees the waiting exchange, whatever failed.
        holder.release(true);
        await waiting?.catch(() => undefined);
      }
    });

    it("keeps every session when a further factor is added", async () => {
      const first = await ownerSession(["email_code"]);
      await addPasskey(first, codeKeyPair("recovery").input);
      const second = await ownerSession(["email_code", "passkey"]);
      const secondCode = await consent(second);
      await addApp(first, null);
      assert.deepEqual([await live(first), await live(second)], [true, true]);
      assert.ok(await exchange(secondCode));
    });

    it("lets one of two sessions add the first factor at the same time, and keeps that one", async () => {
      const passkeySession = await ownerSession(["email_code"]);
      const appSession = await ownerSession(["email_code"]);
      const enrolled = await enrolAuthenticatorApp(appSession, SETTINGS_ON, RING);
      const passkey = new SoftwarePasskey();
      const registration = passkey.register(
        await passkeyRegistrationOptions(passkeySession, "passkey", SETTINGS_ON)
      );
      const outcomes = await Promise.allSettled([
        registerPasskey(
          passkeySession,
          {
            response: registration,
            name: "Laptop",
            kind: "passkey",
            recoveryCodeKey: codeKeyPair("recovery").input,
          },
          SETTINGS_ON
        ),
        keysSide.confirmAuthenticatorApp(
          appSession,
          {
            code: appCode(enrolled.secretText),
            authenticatorId: enrolled.authenticatorId,
            recoveryCodeKey: codeKeyPair("recovery").input,
            proof: null,
          },
          SETTINGS_ON,
          RING
        ),
      ]);
      const codes = outcomes.map((outcome) =>
        outcome.status === "rejected" ? (outcome.reason as { code?: string }).code : "ok"
      );
      assert.deepEqual([...codes].sort(), ["EXOMEM_SESSION_INVALID", "ok"]);
      assert.deepEqual(
        [await live(passkeySession), await live(appSession)],
        codes.map((code) => code === "ok")
      );
    });

    it("refuses a consent that waited while another session added the first factor", async () => {
      const current = await ownerSession(["email_code"]);
      const other = await ownerSession(["email_code"]);
      const waiting = await pendingConsent();
      const passkey = new SoftwarePasskey();
      const registration = passkey.register(
        await passkeyRegistrationOptions(current, "passkey", SETTINGS_ON)
      );
      const holding = await pool.connect();
      try {
        await holding.query("BEGIN");
        await holding.query("SELECT id FROM exomem_tenants WHERE id = $1 FOR UPDATE", [TENANT]);
        const blocked = async (n: number) => {
          for (
            let waited = 0;
            (await count(
              "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()"
            )) < n;
            waited += 1
          ) {
            assert.ok(waited < 1000, `${n} statements wait on a lock`);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const registering = registerPasskey(
          current,
          {
            response: registration,
            name: "Laptop",
            kind: "passkey",
            recoveryCodeKey: codeKeyPair("recovery").input,
          },
          SETTINGS_ON
        );
        await blocked(1);
        const consenting = consent(other, waiting);
        await blocked(2);
        await holding.query("COMMIT");
        await registering;
        assert.equal((await consenting).attached, null);
      } finally {
        await holding.query("ROLLBACK").catch(() => undefined);
        holding.release();
      }
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_oauth_grants WHERE revoked_at IS NULL"),
        0
      );
    });
  });

  describe("the second step and replay (decisions 4 and 5)", () => {
    it("accepts an app code once: a concurrent replay, an older code and a used step are refused", async () => {
      const { secretText } = await addApp(
        await ownerSession(["email_code"]),
        codeKeyPair("recovery").input
      );
      const later = appCode(secretText, 1);
      const [first, second] = [await openPending(), await openPending()];
      const tries = await Promise.allSettled(
        [first, second].map((pending) =>
          completeSecondStepWithApp(
            pending,
            { code: later, browser: testBrowser(), network: "203.0.113.9" },
            RING,
            async () => null
          )
        )
      );
      assert.deepEqual(tries.map((outcome) => outcome.status).sort(), ["fulfilled", "rejected"]);
      const older = await openPending();
      await assert.rejects(
        completeSecondStepWithApp(
          older,
          { code: appCode(secretText), browser: testBrowser(), network: "203.0.113.9" },
          RING,
          async () => null
        ),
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
      await assert.rejects(checkAppInSession(owner, appCode(secretText, 1), RING), {
        code: "SESSION_CHECKS_SPENT",
      });
      const completed = await completeSecondStepWithApp(
        await openPending(),
        { code: appCode(secretText, 1), browser: testBrowser(), network: "203.0.113.9" },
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
        {
          response: passkey.register(
            await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON)
          ),
          name: "Laptop",
          kind: "passkey",
          recoveryCodeKey: codeKeyPair("recovery").input,
        },
        SETTINGS_ON
      );
      passkey.counter = 5;
      const response = passkey.assert(
        await passkeyAuthenticationOptions({ purpose: "sign_in" }, SETTINGS_ON)
      );
      const races = await Promise.allSettled([
        signInWithPasskey(response, SETTINGS_ON, testBrowser()),
        signInWithPasskey(response, SETTINGS_ON, testBrowser()),
      ]);
      assert.deepEqual(races.map((outcome) => outcome.status).sort(), ["fulfilled", "rejected"]);

      passkey.counter = 3;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const backwards = passkey.assert(
          await passkeyAuthenticationOptions({ purpose: "sign_in" }, SETTINGS_ON)
        );
        await assert.rejects(signInWithPasskey(backwards, SETTINGS_ON, testBrowser()), {
          code: "FACTOR_REFUSED",
        });
      }
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind = 'sign_in_factor_notice' AND dedupe_key LIKE '%:counter_refused:%'"
        ),
        1
      );
    });

    it("keeps a backwards counter's marker and notice when the second step's completing transaction rolls back", async () => {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      const { passkeyId } = await registerPasskey(
        fresh,
        {
          response: passkey.register(
            await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON)
          ),
          name: "Laptop",
          kind: "passkey",
          recoveryCodeKey: codeKeyPair("recovery").input,
        },
        SETTINGS_ON
      );
      passkey.counter = 5;
      const pendingDigest = await openPending();
      const { pendingId } = await findPendingSignIn(pendingDigest);
      const completed = await completeSecondStepWithPasskey(
        pendingDigest,
        passkey.assert(
          await passkeyAuthenticationOptions(
            { purpose: "second_step", pendingId, tenantId: TENANT },
            SETTINGS_ON
          )
        ),
        SETTINGS_ON,
        async () => null,
        testBrowser()
      );
      assert.equal(completed.kind, "session");

      passkey.counter = 3;
      const backwardsDigest = await openPending();
      const { pendingId: backwardsPendingId } = await findPendingSignIn(backwardsDigest);
      const backwards = passkey.assert(
        await passkeyAuthenticationOptions(
          { purpose: "second_step", pendingId: backwardsPendingId, tenantId: TENANT },
          SETTINGS_ON
        )
      );
      const challengesBefore = await count(
        "SELECT count(*)::int AS n FROM exomem_sign_in_used_challenges"
      );
      await assert.rejects(
        completeSecondStepWithPasskey(
          backwardsDigest,
          backwards,
          SETTINGS_ON,
          async () => null,
          testBrowser()
        ),
        { code: "FACTOR_REFUSED" }
      );
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind = 'sign_in_factor_notice' AND dedupe_key LIKE '%:counter_refused:%'"
        ),
        1
      );
      const marker = await pool.query(
        "SELECT counter_refusal_notified_at IS NOT NULL AS marked FROM exomem_passkeys WHERE id = $1",
        [passkeyId]
      );
      assert.equal(marker.rows[0]!.marked, true);
      // The refused attempt still consumed its challenge in a committed step: one try, one challenge.
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_sign_in_used_challenges"),
        challengesBefore + 1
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
        {
          response: passkey.register(
            await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON)
          ),
          name: "Laptop",
          kind: "passkey",
          recoveryCodeKey: codeKeyPair("recovery").input,
        },
        SETTINGS_ON
      );
      const stored = await pool.query(
        "SELECT user_verified, prf_enabled FROM exomem_passkeys WHERE id = $1",
        [passkeyId]
      );
      assert.deepEqual(stored.rows[0], { user_verified: false, prf_enabled: "no" });
      passkey.counter = 1;
      const alone = passkey.assert(
        await passkeyAuthenticationOptions({ purpose: "sign_in" }, SETTINGS_ON)
      );
      await assert.rejects(signInWithPasskey(alone, SETTINGS_ON, testBrowser()), {
        code: "FACTOR_REFUSED",
      });

      const pendingDigest = await openPending();
      const { pendingId } = await findPendingSignIn(pendingDigest);
      passkey.counter = 2;
      const response = passkey.assert(
        await passkeyAuthenticationOptions(
          { purpose: "second_step", pendingId, tenantId: TENANT },
          SETTINGS_ON
        )
      );
      const completed = await completeSecondStepWithPasskey(
        pendingDigest,
        response,
        SETTINGS_OFF,
        async () => null,
        testBrowser()
      );
      assert.equal(completed.kind, "session");

      await renamePasskey(fresh, passkeyId, "Work laptop");
      // A removed passkey gets its own code, so the page can tell the browser's provider to forget
      // it. The options come while the passkey is still active, as the page's own would have.
      const removedPending = await openPending();
      const { pendingId: removedPendingId } = await findPendingSignIn(removedPending);
      passkey.counter = 3;
      const removed = passkey.assert(
        await passkeyAuthenticationOptions(
          { purpose: "second_step", pendingId: removedPendingId, tenantId: TENANT },
          SETTINGS_ON
        )
      );
      await keysSide.removePasskey(fresh, passkeyId, { proof: null });
      const row = await pool.query(
        "SELECT name, revoked_at IS NOT NULL AS revoked, revoked_cause FROM exomem_passkeys WHERE id = $1",
        [passkeyId]
      );
      assert.deepEqual(row.rows[0], { name: "Work laptop", revoked: true, revoked_cause: "owner" });
      await assert.rejects(
        completeSecondStepWithPasskey(
          removedPending,
          removed,
          SETTINGS_ON,
          async () => null,
          testBrowser()
        ),
        { code: "PASSKEY_UNKNOWN" }
      );
    });

    it("locks the app at 100 consecutive misses, keeps it a factor, and emails the owner once", async () => {
      const owner = await ownerSession(["email_code"]);
      await addApp(owner, codeKeyPair("recovery").input);
      await pool.query("UPDATE exomem_totp_authenticators SET consecutive_misses = 99");
      await assert.rejects(checkAppInSession(owner, "000000", RING), { code: "FACTOR_REFUSED" });
      await assert.rejects(checkAppInSession(owner, "000000", RING), {
        code: "AUTHENTICATOR_LOCKED",
      });
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_totp_authenticators WHERE locked_at IS NOT NULL"
        ),
        1
      );
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE dedupe_key LIKE '%:app_locked:%'"
        ),
        1
      );
      await assert.rejects(ownerSession(["email_code"]), {
        code: "23514",
        constraint: "exomem_sessions_second_factor",
      });
    });

    it("keeps an invitation unused through a wrong code, and admits it in the transaction that completes the step", async () => {
      const { secretText } = await addApp(
        await ownerSession(["email_code"]),
        codeKeyPair("recovery").input
      );
      // An owner who has not finished checkout may redeem an invitation for the same account.
      await pool.query(
        `INSERT INTO exomem_entitlements (tenant_id, source, source_state, effective_state, capabilities, resource_limits)
         VALUES ($1, 'paddle', 'awaiting_checkout', 'provisioning', '[]', '{}')`,
        [TENANT]
      );
      await pool.query("DELETE FROM exomem_cloud_capacity");
      await pool.query(
        "INSERT INTO exomem_cloud_capacity (node, cell_slots, observed_at) VALUES ('flows-node', 10, now())"
      );
      const inviteDigest = randomBytes(32);
      await pool.query(
        `INSERT INTO exomem_invites (
           token_digest, email_normalized, entitlement_source, entitlement_capabilities,
           entitlement_limits, created_by_principal_digest, expires_at
         ) VALUES ($1, $2, 'complimentary', '["capture","recall"]'::jsonb, '{}'::jsonb, $3, now() + interval '1 day')`,
        [inviteDigest, EMAIL, randomBytes(32)]
      );
      await assert.rejects(
        admitInviteForBrowser({
          inviteDigest,
          oauth: null,
          options: { monthlyUpdateEmail: false, browser: testBrowser() },
        }),
        (error) => error instanceof SecondStepRequired
      );
      const pendingDigest = randomBytes(32);
      await openInvitationSecondStep({
        tenantId: TENANT,
        inviteDigest,
        formNonce: null,
        pendingDigest,
      });
      const admit = (input: Parameters<Parameters<typeof completeSecondStepWithApp>[3]>[0]) =>
        admitInviteForBrowser({
          inviteDigest: input.inviteDigest,
          oauth: null,
          options: {
            monthlyUpdateEmail: false,
            browser: testBrowser(),
            ownerFactorCheck: input.ownerFactorCheck,
          },
        });
      const unused =
        "SELECT count(*)::int AS n FROM exomem_invites WHERE token_digest = $1 AND consumed_at IS NULL";

      await assert.rejects(
        completeSecondStepWithApp(
          pendingDigest,
          { code: "000000", browser: testBrowser(), network: "203.0.113.9" },
          RING,
          admit
        ),
        { code: "FACTOR_REFUSED" }
      );
      assert.equal(await count(unused, [inviteDigest]), 1);

      const completed = await completeSecondStepWithApp(
        pendingDigest,
        { code: appCode(secretText, 1), browser: testBrowser(), network: "203.0.113.9" },
        RING,
        admit
      );
      assert.equal(completed.kind, "invitation");
      assert.equal(await count(unused, [inviteDigest]), 0);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_sign_in_pending"), 0);
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_sessions WHERE auth_methods = ARRAY['invitation', 'totp']::text[] AND revoked_at IS NULL"
        ),
        1
      );
    });
  });

  describe("the operator's unlock (task 4.4)", () => {
    it("clears the second-step budgets that authenticator-app misses spent, and leaves the app's miss count and lock alone", async () => {
      const { secretText } = await addApp(
        await ownerSession(["email_code"]),
        codeKeyPair("recovery").input
      );
      const network = clientNetworkKey("198.51.100.77");
      for (let miss = 0; miss < 20; miss += 1) {
        await assert.rejects(
          completeSecondStepWithApp(
            await openPending(),
            { code: "000000", browser: testBrowser(), network },
            RING,
            async () => null
          ),
          { code: "FACTOR_REFUSED" }
        );
      }
      // The account's budget of 20 is spent: even the right code is refused before it is compared,
      // with the rate-limit answer that tells the page to ask for a wait, not a fresh sign-in.
      await assert.rejects(
        completeSecondStepWithApp(
          await openPending(),
          { code: appCode(secretText, 1), browser: testBrowser(), network },
          RING,
          async () => null
        ),
        { code: "RATE_LIMITED" }
      );
      const appBefore = await pool.query(
        "SELECT consecutive_misses, locked_at, last_accepted_step FROM exomem_totp_authenticators"
      );

      assert.deepEqual(await unlockSignInCodes({ email: EMAIL, networkAddress: "198.51.100.77" }), {
        spent: ["signInCodeFailureAccount"],
        account: true,
      });
      assert.deepEqual(
        (
          await pool.query(
            "SELECT consecutive_misses, locked_at, last_accepted_step FROM exomem_totp_authenticators"
          )
        ).rows,
        appBefore.rows
      );
      assert.equal(appBefore.rows[0]!.consecutive_misses, 20);

      const completed = await completeSecondStepWithApp(
        await openPending(),
        { code: appCode(secretText, 1), browser: testBrowser(), network },
        RING,
        async () => null
      );
      assert.equal(completed.tenantId, TENANT);
    });
  });

  describe("recovery (decision 7)", () => {
    let appSecret = "";
    async function accountWithFactorAndGrant() {
      const recovery = codeKeyPair("recovery");
      const owner = await ownerSession(["email_code"]);
      appSecret = (await addApp(owner, recovery.input)).secretText;
      const client = await pool.query<{ id: string }>(
        "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
      );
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
        signatures: [
          {
            codeKeyId: challenge.codeKeys[0]!.id,
            signature: recovery.sign(TENANT, Buffer.from(challenge.challenge, "hex")),
          },
        ],
        browser: testBrowser(),
        network: "203.0.113.9",
      });
    }

    it("revokes every grant, session and factor, refuses owner sessions and the account's tokens until a new factor, and ends with an owner session", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      await assert.rejects(
        recoverWithCode(await openPending(), {
          signatures: [{ codeKeyId: randomUUID(), signature: randomBytes(64) }],
          browser: testBrowser(),
          network: "203.0.113.9",
        }),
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
      assert.deepEqual(state.rows[0], {
        live_grants: 0,
        live_families: 0,
        live_sessions: 0,
        apps: 0,
        tokens_allowed: false,
      });
      await assert.rejects(ownerSession(["email_code", "totp"]), {
        code: "23514",
        constraint: "exomem_sessions_second_factor",
      });

      const actor: FactorActor = {
        kind: "recovery",
        recoverySessionId: recovered.recovery.recoverySessionId,
        tenantId: TENANT,
        browser: testBrowser(),
      };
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

    it("answers a live recovery session past a dead owner cookie", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      const recovered = await recover(recovery);
      // The browser still carries cookies of the revoked owner session: the factor routes must
      // reach the live recovery session behind them, not refuse on the dead owner path.
      const request = new Request("https://example.test/api/evermatter/access/factors", {
        headers: {
          cookie: `${SESSION_COOKIE.name}=${generateExternalToken()}; ${RECOVERY_SESSION_COOKIE.name}=${recovered.recovery.sessionToken}`,
        },
      });
      const actor = await resolveFactorActor(request, { mutation: false });
      assert.deepEqual(
        {
          kind: actor.kind,
          recoverySessionId: actor.kind === "recovery" ? actor.recoverySessionId : null,
        },
        { kind: "recovery", recoverySessionId: recovered.recovery.recoverySessionId }
      );
    });

    it("takes one signature per active code key as one try, verifies each against its own key, and returns no public key", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      const contact = codeKeyPair("contact", 2);
      await pool.query(
        "INSERT INTO exomem_code_keys (tenant_id, kind, version, public_key) VALUES ($1, 'contact', 2, $2)",
        [TENANT, Buffer.from(contact.input.publicKey, "hex")]
      );
      const pending = await openPending();
      const challenge = await recoveryChallenge(pending);
      assert.equal(challenge.tenantId, TENANT);
      assert.deepEqual(
        challenge.codeKeys.map((key) => Object.keys(key).sort()),
        [
          ["id", "version"],
          ["id", "version"],
        ]
      );
      const message = Buffer.from(challenge.challenge, "hex");
      const byVersion = new Map(challenge.codeKeys.map((key) => [key.version, key.id]));
      const tries = "SELECT tries FROM exomem_sign_in_pending WHERE secret_digest = $1";

      // The typed code is the contact code: the page signs with the key it derives for each version,
      // so the recovery key's signature is wrong and the contact key's is right.
      const wrongForRecovery = contact.sign(TENANT, message);
      await assert.rejects(
        recoverWithCode(pending, {
          signatures: [
            { codeKeyId: byVersion.get(1)!, signature: wrongForRecovery },
            { codeKeyId: byVersion.get(2)!, signature: recovery.sign(TENANT, message) },
          ],
          browser: testBrowser(),
          network: "203.0.113.9",
        }),
        { code: "FACTOR_REFUSED" }
      );
      assert.equal(
        (await pool.query(tries, [pending])).rows[0]!.tries,
        1,
        "a refused call with two signatures is one try"
      );

      await recoverWithCode(pending, {
        signatures: [
          { codeKeyId: byVersion.get(1)!, signature: wrongForRecovery },
          { codeKeyId: byVersion.get(2)!, signature: contact.sign(TENANT, message) },
        ],
        browser: testBrowser(),
        network: "203.0.113.9",
      });
      assert.notEqual(
        (
          await pool.query("SELECT factors_pending_since FROM exomem_tenants WHERE id = $1", [
            TENANT,
          ])
        ).rows[0]!.factors_pending_since,
        null
      );
    });

    it("lists the apps a recovery disconnected in its email and on Home after the new factor, until the owner acknowledges them", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      const recovered = await recover(recovery);
      const actor: FactorActor = {
        kind: "recovery",
        recoverySessionId: recovered.recovery.recoverySessionId,
        tenantId: TENANT,
        browser: testBrowser(),
      };
      const during = (await readSecurityCard(actor)).card;
      assert.equal(during.recovery, null, "the recovery view shows no list before the new factor");
      assert.ok(
        during.mailboxProofUntil,
        "the recovery session's own sign-in still proves the mailbox"
      );
      await assert.rejects(dismissFactorRecommendation(actor), {
        code: "RECOVERY_SESSION_INVALID",
      });
      await assert.rejects(acknowledgeRecovery(actor), { code: "RECOVERY_SESSION_INVALID" });

      const sent: { to: string; textContent: string }[] = [];
      await drainExomemEmailOutbox(
        {},
        { publicBaseUrl: ORIGIN, sendEmail: async (input) => (sent.push(input), { success: true }) }
      );
      const notice = sent.find(
        (message) => message.to === EMAIL && message.textContent.includes("Apps to connect again")
      );
      assert.ok(notice, "the recovery email names the apps to connect again");
      assert.match(notice.textContent, /Apps to connect again: Exomem CLI\./);

      const { ownerSession: finished } = await addApp(actor, null, SETTINGS_OFF);
      const owner: FactorActor = {
        kind: "owner",
        sessionId: finished!.sessionId,
        tenantId: TENANT,
        userId: USER,
        reviewer: false,
      };
      const listed = (await readSecurityCard(owner)).card.recovery;
      assert.equal(listed?.apps.length, 1);
      assert.equal(listed.apps[0]!.name, "Exomem CLI");
      assert.equal(listed.more, false);
      await acknowledgeRecovery(owner);
      assert.equal(
        (await readSecurityCard(owner)).card.recovery,
        null,
        "an acknowledged list leaves Home in every browser"
      );
    });

    it("keeps Not now for the account, reports the highest code-key version ever held, the unused mailbox proof and the WebAuthn user handle", async () => {
      const fresh = await ownerSession(["email_code"]);
      const before = await readSecurityCard(fresh);
      assert.equal(before.card.highestCodeKeyVersion, 0);
      assert.equal(before.card.recommendationDismissedAt, null);
      assert.ok(
        before.card.mailboxProofUntil,
        "a fresh emailed-code sign-in proves the mailbox once"
      );
      assert.equal(before.webauthnUserHandle, null);

      const dismissedAt = await dismissFactorRecommendation(fresh);
      const elsewhere = await ownerSession(["email_code"]);
      assert.equal(
        (await readSecurityCard(elsewhere)).card.recommendationDismissedAt,
        dismissedAt,
        "another browser's session reads the same answer"
      );

      await addApp(fresh, codeKeyPair("recovery").input);
      // A revoked key's version stays taken: the page must never derive a new key with it.
      await pool.query(
        "INSERT INTO exomem_code_keys (tenant_id, kind, version, public_key, revoked_at) VALUES ($1, 'contact', 4, $2, now())",
        [TENANT, Buffer.from(codeKeyPair("contact", 4).input.publicKey, "hex")]
      );
      const handle = randomBytes(32);
      await pool.query("UPDATE exomem_tenants SET webauthn_user_handle = $2 WHERE id = $1", [
        TENANT,
        handle,
      ]);
      const after = await readSecurityCard(fresh);
      assert.deepEqual(
        after.card.codeKeys.map((key) => key.version),
        [1]
      );
      assert.equal(after.card.highestCodeKeyVersion, 4);
      assert.equal(after.card.mailboxProofUntil, null, "the first factor used the mailbox proof");
      assert.equal(after.webauthnUserHandle, handle.toString("base64url"));
    });

    it("leaves no owner session from a second step that races a recovery", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      const signIn = await openPending();
      const racing = await Promise.allSettled([
        completeSecondStepWithApp(
          signIn,
          { code: appCode(appSecret, 1), browser: testBrowser(), network: "203.0.113.9" },
          RING,
          async () => null
        ),
        recover(recovery),
      ]);
      assert.equal(racing[1]!.status, "fulfilled");
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_sessions WHERE revoked_at IS NULL"),
        0
      );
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
      await pool.query("UPDATE exomem_tenants SET factors_pending_since = now() WHERE id = $1", [
        TENANT,
      ]);
      const emailedOnly = await pool.query<{ id: string }>(
        `INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, auth_methods, expires_at)
         VALUES ($1, $2, $3, ARRAY['email_code'], now() + interval '1 hour') RETURNING id`,
        [TENANT, randomBytes(32), randomBytes(32)]
      );
      await pool.query(
        "UPDATE exomem_totp_authenticators SET removed_at = now() WHERE tenant_id = $1",
        [TENANT]
      );
      const actor: FactorActor = {
        kind: "recovery",
        recoverySessionId: emailedOnly.rows[0]!.id,
        tenantId: TENANT,
        browser: testBrowser(),
      };
      await assert.rejects(addApp(actor, null), { code: "FACTOR_CHECK_REQUIRED" });

      const stale = await pool.query<{ id: string }>(
        `INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, auth_methods, expires_at, created_at)
         VALUES ($1, $2, $3, ARRAY['email_code', 'code_key'], now() + interval '1 hour', now() - interval '11 minutes') RETURNING id`,
        [TENANT, randomBytes(32), randomBytes(32)]
      );
      await assert.rejects(
        addApp(
          {
            kind: "recovery",
            recoverySessionId: stale.rows[0]!.id,
            tenantId: TENANT,
            browser: testBrowser(),
          },
          null
        ),
        { code: "MAILBOX_PROOF_REQUIRED" }
      );
      assert.notEqual(
        (
          await pool.query("SELECT factors_pending_since FROM exomem_tenants WHERE id = $1", [
            TENANT,
          ])
        ).rows[0]!.factors_pending_since,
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
      const appActor: FactorActor = {
        kind: "recovery",
        recoverySessionId: first.recovery.recoverySessionId,
        tenantId: TENANT,
        browser: testBrowser(),
      };
      const passkeyActor: FactorActor = {
        kind: "recovery",
        recoverySessionId: second.rows[0]!.id,
        tenantId: TENANT,
        browser: testBrowser(),
      };
      const enrolled = await enrolAuthenticatorApp(appActor, SETTINGS_ON, RING);
      const passkey = new SoftwarePasskey();
      const registration = passkey.register(
        await passkeyRegistrationOptions(passkeyActor, "passkey", SETTINGS_ON)
      );
      const outcomes = await Promise.allSettled([
        keysSide.confirmAuthenticatorApp(
          appActor,
          {
            code: appCode(enrolled.secretText),
            authenticatorId: enrolled.authenticatorId,
            recoveryCodeKey: null,
            proof: null,
          },
          SETTINGS_ON,
          RING
        ),
        registerPasskey(
          passkeyActor,
          { response: registration, name: "Laptop", kind: "passkey", recoveryCodeKey: null },
          SETTINGS_ON
        ),
      ]);
      // Each takes the tenant row first, so the second waits, then finds enrolment no longer pending
      // and refuses its recovery session; without that order the two would deadlock (40P01).
      assert.deepEqual(
        outcomes
          .map((outcome) =>
            outcome.status === "rejected" ? (outcome.reason as { code?: string }).code : "ok"
          )
          .sort(),
        ["RECOVERY_SESSION_INVALID", "ok"]
      );
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_sessions WHERE revoked_at IS NULL"),
        1
      );
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_tenants WHERE factors_pending_since IS NOT NULL"
        ),
        0
      );
    });

    it("keeps service credentials but refuses them until a new factor, refuses a new grant, and sends the app's window to Home", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      const resource = "https://example.test/mcp";
      await pool.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('flowscellaaaaaaa', $1, 'running')",
        [TENANT]
      );
      const credentialDigest = randomBytes(32);
      await pool.query(
        `INSERT INTO exomem_cloud_service_credentials (tenant_id, principal, secret_digest, created_by_principal_digest)
         VALUES ($1, 'service:flows-probe', $2, $3)`,
        [TENANT, credentialDigest, randomBytes(32)]
      );
      assert.ok(await findCloudServiceCredential(credentialDigest, resource));

      const recovered = await recover(recovery);
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_cloud_service_credentials WHERE revoked_at IS NULL"
        ),
        1
      );
      assert.equal(await findCloudServiceCredential(credentialDigest, resource), null);
      // An assistant grant written after the recovery is refused outright.
      const client = await pool.query<{ id: string }>(
        "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes)
           VALUES ($1, $2, $3, $4, ARRAY['exomem.read', 'exomem.write'])`,
          [USER, TENANT, client.rows[0]!.id, resource]
        ),
        { code: "23514", constraint: "exomem_oauth_grants_not_pending_enrolment" }
      );
      assert.equal(await finishRecoveryFirst(recovered.recovery.sessionToken), true);

      await addApp(
        {
          kind: "recovery",
          recoverySessionId: recovered.recovery.recoverySessionId,
          tenantId: TENANT,
          browser: testBrowser(),
        },
        null,
        SETTINGS_OFF
      );
      assert.ok(await findCloudServiceCredential(credentialDigest, resource));
      assert.equal(await finishRecoveryFirst(recovered.recovery.sessionToken), false);
    });

    it("refuses an assistant grant that races a recovery, in either order, and leaves none alive after the new factor", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      // The racing grant needs its own identity: the helper's grant at /mcp is still active.
      const resource = "https://example.test/mcp-assistant";
      await pool.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('flowscellbbbbbbb', $1, 'running')",
        [TENANT]
      );
      const clientId = (
        await pool.query<{ id: string }>(
          "SELECT id FROM exomem_oauth_clients WHERE client_id = 'exomem-cloud-cli'"
        )
      ).rows[0]!.id;
      const insertGrant = (db: Pool | PoolClient) =>
        db.query<{ id: string }>(
          `INSERT INTO exomem_oauth_grants (user_id, tenant_id, client_id, resource, scopes)
           VALUES ($1, $2, $3, $4, ARRAY['exomem.read', 'exomem.write']) RETURNING id`,
          [USER, TENANT, clientId, resource]
        );
      // Tests run one at a time, so any lock wait in the database is the one this case started.
      const someoneWaits = async () => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (await count("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted")) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.fail("no statement waited on a lock");
      };

      // The recovery first: a grant written while a transaction holds the tenant row FOR UPDATE
      // waits, then reads the pending mark that transaction set, and is refused.
      const holding = await pool.connect();
      const waiting = await pool.connect();
      try {
        await holding.query("BEGIN");
        await holding.query("SELECT id FROM exomem_tenants WHERE id = $1 FOR UPDATE", [TENANT]);
        const racing = insertGrant(waiting).then(
          () => "inserted",
          (error: { code?: string; constraint?: string }) => `${error.code} ${error.constraint}`
        );
        await someoneWaits();
        await holding.query(
          "UPDATE exomem_tenants SET factors_pending_since = now() WHERE id = $1",
          [TENANT]
        );
        await holding.query("COMMIT");
        assert.equal(await racing, "23514 exomem_oauth_grants_not_pending_enrolment");
      } finally {
        // A client released with an open transaction aborts whatever the pool hands it to next.
        await holding.query("ROLLBACK").catch(() => undefined);
        holding.release();
        waiting.release();
      }
      // That transaction stood in for a recovery; the account is not really pending.
      await pool.query("UPDATE exomem_tenants SET factors_pending_since = NULL WHERE id = $1", [
        TENANT,
      ]);

      // The grant first: the recovery waits for it to commit, then revokes it with its token.
      const pending = await openPending();
      const challenge = await recoveryChallenge(pending);
      const signature = recovery.sign(TENANT, Buffer.from(challenge.challenge, "hex"));
      const granting = await pool.connect();
      const accessDigest = randomBytes(32);
      let recovered: Awaited<ReturnType<typeof recoverWithCode>> | undefined;
      try {
        await granting.query("BEGIN");
        const grantId = (await insertGrant(granting)).rows[0]!.id;
        const family = await granting.query<{ id: string }>(
          "INSERT INTO exomem_oauth_token_families (grant_id, client_id, expires_at) VALUES ($1, $2, now() + interval '1 day') RETURNING id",
          [grantId, clientId]
        );
        await granting.query(
          `INSERT INTO exomem_oauth_access_tokens (access_digest, grant_id, family_id, client_id, resource, scopes, expires_at)
           VALUES ($1, $2, $3, $4, $5, ARRAY['exomem.read', 'exomem.write'], now() + interval '1 hour')`,
          [accessDigest, grantId, family.rows[0]!.id, clientId, resource]
        );
        const recovering = recoverWithCode(pending, {
          signatures: [{ codeKeyId: challenge.codeKeys[0]!.id, signature }],
          browser: testBrowser(),
          network: "203.0.113.9",
        });
        await someoneWaits();
        await granting.query("COMMIT");
        recovered = await recovering;
      } finally {
        await granting.query("ROLLBACK").catch(() => undefined);
        granting.release();
      }
      assert.ok(recovered, "the recovery completes after the grant commits");
      const raced = await pool.query(
        `SELECT token.revoked_at IS NOT NULL AS token_revoked, oauth_grant.revoked_at IS NOT NULL AS grant_revoked
         FROM exomem_oauth_access_tokens AS token JOIN exomem_oauth_grants AS oauth_grant ON oauth_grant.id = token.grant_id
         WHERE token.access_digest = $1`,
        [accessDigest]
      );
      assert.deepEqual(raced.rows[0], { token_revoked: true, grant_revoked: true });

      await addApp(
        {
          kind: "recovery",
          recoverySessionId: recovered.recovery.recoverySessionId,
          tenantId: TENANT,
          browser: testBrowser(),
        },
        null,
        SETTINGS_OFF
      );
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_oauth_grants WHERE revoked_at IS NULL"),
        0
      );
      assert.equal(await findCloudOAuthAccessToken(accessDigest, [resource]), null);
    });

    for (const factorsSwitch of ["on", "off"]) {
      it(`gives no owner session from the emailed code or an invitation alone, to an account with a factor or pending enrolment, with the switch ${factorsSwitch}`, async () => {
        const previous = process.env.EXOMEM_SIGN_IN_FACTORS;
        process.env.EXOMEM_SIGN_IN_FACTORS = factorsSwitch;
        try {
          const { recovery } = await accountWithFactorAndGrant();
          const sessionsWithFactor = await count(liveOwnerSessions);
          const withFactor = (await redeemEmailedCode()).outcome;
          assert.ok(withFactor.ok && withFactor.kind === "second_step");
          await assert.rejects(
            admitInviteForBrowser({
              inviteDigest: await ownerInvitation(),
              oauth: null,
              options: { monthlyUpdateEmail: false, browser: testBrowser() },
            }),
            (error) => error instanceof SecondStepRequired
          );
          assert.equal(await count(liveOwnerSessions), sessionsWithFactor);

          await recover(recovery);
          const pending = (await redeemEmailedCode()).outcome;
          assert.ok(pending.ok && pending.kind === "recovery");
          await assert.rejects(
            admitInviteForBrowser({
              inviteDigest: await ownerInvitation(),
              oauth: null,
              options: { monthlyUpdateEmail: false, browser: testBrowser() },
            }),
            { code: "RECOVERY_UNFINISHED" }
          );
          assert.equal(await count(liveOwnerSessions), 0);
        } finally {
          if (previous === undefined) delete process.env.EXOMEM_SIGN_IN_FACTORS;
          else process.env.EXOMEM_SIGN_IN_FACTORS = previous;
        }
      });
    }

    it("refuses a recovery session at every operation of the keys side's interface", async () => {
      const { recovery } = await accountWithFactorAndGrant();
      const owner = await ownerSession(["email_code", "totp"]);
      const credentialId = randomBytes(16);
      await pool.query(
        `INSERT INTO exomem_passkeys (tenant_id, credential_id, public_key, algorithm, aaguid, backup_eligible, backup_state, user_verified, name)
         VALUES ($1, $2, $3, -7, '00000000-0000-0000-0000-000000000000', false, false, true, 'Laptop')`,
        [TENANT, credentialId, randomBytes(65)]
      );
      const asOwner = { id: owner.sessionId, tenantId: TENANT, userId: USER };
      // The same lookups find the key through an owner session, so the refusals below are the session's.
      assert.ok(await keysSide.findPasskey(asOwner, b64url(credentialId)));
      assert.equal((await keysSide.listPasskeys(asOwner)).length, 1);

      const recovered = await recover(recovery);
      const asRecovery = {
        id: recovered.recovery.recoverySessionId,
        tenantId: TENANT,
        userId: USER,
      };
      const key = codeKeyPair("recovery", 2).input;
      const invalid = { code: "EXOMEM_SESSION_INVALID" };
      assert.equal(await keysSide.findPasskey(asRecovery, b64url(credentialId)), null);
      assert.deepEqual(await keysSide.listPasskeys(asRecovery), []);
      await assert.rejects(keysSide.revokePasskey(asRecovery, b64url(credentialId), null), invalid);
      await assert.rejects(
        keysSide.completeRekey(asRecovery, { keep: [], codeKeys: [key] }, null),
        invalid
      );
      await assert.rejects(keysSide.addCodeKey(asRecovery, key, null), invalid);
      await assert.rejects(keysSide.revokeCodeKey(asRecovery, randomUUID(), null), invalid);
      await assert.rejects(keysSide.replaceCodeKeys(asRecovery, [key], null), invalid);
      await assert.rejects(keysSide.checkTotp(asRecovery, appCode(appSecret)), invalid);
      await assert.rejects(keysSide.sendEmailCheck(asRecovery), invalid);
      await assert.rejects(keysSide.passEmailCheck(asRecovery, "123456"), invalid);
      assert.equal(await keysSide.takeFreshEmailCheck(asRecovery), false);
      await assert.rejects(keysSide.sessionAuthentication(asRecovery), invalid);
    });

    it("stores no code: no row of the sign-in tables holds an emailed or app code or the app's seed after enrolment, a second step and a recovery", async () => {
      const recovery = codeKeyPair("recovery");
      const owner = await ownerSession(["email_code"], 30);
      await sendEmailCheck(owner);
      const checkCode = await emailedCheckCode();
      await passEmailCheck(owner, checkCode);
      const enrolled = await enrolAuthenticatorApp(owner, SETTINGS_ON, RING);
      const confirmCode = appCode(enrolled.secretText);
      await keysSide.confirmAuthenticatorApp(
        owner,
        {
          code: confirmCode,
          authenticatorId: enrolled.authenticatorId,
          recoveryCodeKey: recovery.input,
          proof: null,
        },
        SETTINGS_ON,
        RING
      );
      const { code: signInCode, outcome } = await redeemEmailedCode();
      assert.ok(outcome.ok && outcome.kind === "second_step");
      const stepCode = appCode(enrolled.secretText, 1);
      await completeSecondStepWithApp(
        tokenDigest(outcome.pendingSecret)!,
        { code: stepCode, browser: testBrowser(), network: "203.0.113.9" },
        RING,
        async () => null
      );
      const recovered = await recover(recovery);
      const actor: FactorActor = {
        kind: "recovery",
        recoverySessionId: recovered.recovery.recoverySessionId,
        tenantId: TENANT,
        browser: testBrowser(),
      };
      const again = await enrolAuthenticatorApp(actor, SETTINGS_OFF, RING);
      const againCode = appCode(again.secretText);
      await keysSide.confirmAuthenticatorApp(
        actor,
        {
          code: againCode,
          authenticatorId: again.authenticatorId,
          recoveryCodeKey: null,
          proof: null,
        },
        SETTINGS_OFF,
        RING
      );

      const plaintexts = [
        checkCode,
        confirmCode,
        signInCode,
        stepCode,
        againCode,
        enrolled.secretText,
        again.secretText,
      ];
      // Timestamps and random ids are left out: their digits could spell a six-digit code by chance.
      // So could the hex text of random bytes: a bytea column is searched for the code's own bytes.
      const columns = await pool.query<{
        table_name: string;
        column_name: string;
        data_type: string;
      }>(
        `SELECT table_name, column_name, data_type FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND data_type NOT LIKE 'timestamp%' AND data_type <> 'uuid'
           AND table_name = ANY($1::text[])`,
        [
          [
            "exomem_passkeys",
            "exomem_totp_authenticators",
            "exomem_code_keys",
            "exomem_sign_in_pending",
            "exomem_recovery_sessions",
            "exomem_session_email_checks",
            "exomem_sign_in_used_challenges",
            "exomem_sessions",
            "exomem_access_tokens",
            "exomem_email_outbox",
            "exomem_tenants",
          ],
        ]
      );
      assert.ok(columns.rows.length > 50);
      const holders: string[] = [];
      for (const { table_name, column_name, data_type } of columns.rows) {
        const held =
          data_type === "bytea"
            ? `position(convert_to(secret.plaintext, 'UTF8') IN "${column_name}") > 0`
            : `"${column_name}"::text LIKE '%' || secret.plaintext || '%'`;
        const found = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM "${table_name}"
           WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) AS secret(plaintext) WHERE ${held})`,
          [plaintexts]
        );
        if (found.rows[0]!.n > 0) holders.push(`${table_name}.${column_name}`);
      }
      assert.deepEqual(holders, []);
    });
  });

  describe("the browser at each way in (email-owner-on-new-browser)", () => {
    const RESET_ON: SignInFactorSettings = { ...SETTINGS_ON, resetOn: true };

    /** How many new-browser emails the account has, and how many recorded browsers. */
    const told = async () => ({
      emails: await count(
        "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind = 'new_browser_sign_in'"
      ),
      browsers: await count("SELECT count(*)::int AS n FROM exomem_recorded_browsers"),
    });

    /** A browser that the account knows from before, recorded in silence. */
    async function recordedBrowser() {
      const browser = testBrowser();
      await interactiveTransaction((tx) =>
        recordBrowserSignIn(tx, { tenantId: TENANT, browser, opensAccount: true })
      );
      return browser;
    }

    /** An account with a passkey, an authenticator app and a recovery code. */
    async function accountWithFactors() {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      const recovery = codeKeyPair("recovery");
      await registerPasskey(
        fresh,
        {
          response: passkey.register(
            await passkeyRegistrationOptions(fresh, "passkey", SETTINGS_ON)
          ),
          name: "Laptop",
          kind: "passkey",
          recoveryCodeKey: recovery.input,
        },
        SETTINGS_ON
      );
      const { secretText } = await addApp(fresh, null);
      return { passkey, secretText, recovery };
    }

    async function signInByPasskeyAlone(passkey: SoftwarePasskey, browser: SigningInBrowser) {
      passkey.counter += 1;
      const options = await passkeyAuthenticationOptions({ purpose: "sign_in" }, SETTINGS_ON);
      await signInWithPasskey(passkey.assert(options), SETTINGS_ON, browser);
    }

    it("signs in by passkey alone only the account that the switch names, and keeps the passkey", async () => {
      const { passkey } = await accountWithFactors();
      const trial = { ...SETTINGS_ON, factorsOn: false };
      const signIn = async () => {
        passkey.counter += 1;
        const options = await passkeyAuthenticationOptions({ purpose: "sign_in" }, trial);
        return signInWithPasskey(passkey.assert(options), trial, testBrowser());
      };
      const sessions = () => count("SELECT count(*)::int AS n FROM exomem_sessions");
      const before = await sessions();
      process.env.EXOMEM_PUBLIC_BASE_URL = ORIGIN;
      try {
        process.env.EXOMEM_SIGN_IN_FACTORS = randomUUID();
        // Not PASSKEY_UNKNOWN: on that answer the page tells the provider to forget the passkey.
        await assert.rejects(signIn(), { code: "FACTOR_REFUSED", status: 401 });
        assert.equal(await sessions(), before);
        process.env.EXOMEM_SIGN_IN_FACTORS = TENANT;
        assert.equal((await signIn()).tenantId, TENANT);
        assert.equal(await sessions(), before + 1);
      } finally {
        delete process.env.EXOMEM_SIGN_IN_FACTORS;
        delete process.env.EXOMEM_PUBLIC_BASE_URL;
      }
    });

    it("tells the owner once about a browser that signs in with an emailed code", async () => {
      const browser = testBrowser();
      assert.equal((await redeemEmailedCode(browser)).outcome.ok, true);
      assert.deepEqual(await told(), { emails: 1, browsers: 1 });
      assert.equal((await redeemEmailedCode(browser)).outcome.ok, true);
      assert.deepEqual(await told(), { emails: 1, browsers: 1 });
    });

    it("says nothing about a right code while the second step is open, then tells the owner when the app or a passkey completes it", async () => {
      const { passkey, secretText } = await accountWithFactors();
      const byApp = testBrowser();
      const opened = (await redeemEmailedCode(byApp)).outcome;
      assert.ok(opened.ok && opened.kind === "second_step");
      assert.deepEqual(await told(), { emails: 0, browsers: 0 });
      await completeSecondStepWithApp(
        digestSecret(opened.pendingSecret),
        { code: appCode(secretText, 1), browser: byApp, network: "203.0.113.9" },
        RING,
        async () => null
      );
      assert.deepEqual(await told(), { emails: 1, browsers: 1 });

      const byPasskey = testBrowser();
      const pendingDigest = await openPending();
      const { pendingId } = await findPendingSignIn(pendingDigest);
      passkey.counter += 1;
      const response = passkey.assert(
        await passkeyAuthenticationOptions(
          { purpose: "second_step", pendingId, tenantId: TENANT },
          SETTINGS_ON
        )
      );
      await completeSecondStepWithPasskey(
        pendingDigest,
        response,
        SETTINGS_ON,
        async () => null,
        byPasskey
      );
      assert.deepEqual(await told(), { emails: 2, browsers: 2 });
    });

    it("tells the owner once about a browser that signs in with a passkey alone", async () => {
      const { passkey } = await accountWithFactors();
      const browser = testBrowser();
      await signInByPasskeyAlone(passkey, browser);
      await signInByPasskeyAlone(passkey, browser);
      assert.deepEqual(await told(), { emails: 1, browsers: 1 });
    });

    it("tells an owner whose account exists already when an invitation signs a new browser in, and knows that browser from then on", async () => {
      const inviteDigest = await ownerInvitation();
      const browser = testBrowser();
      await admitInviteForBrowser({
        inviteDigest,
        oauth: null,
        options: { monthlyUpdateEmail: false, browser },
      });
      assert.deepEqual(await told(), { emails: 1, browsers: 1 });
      assert.equal((await redeemEmailedCode(browser)).outcome.ok, true);
      assert.deepEqual(await told(), { emails: 1, browsers: 1 });
    });

    for (const [who, emails] of [
      ["a recorded browser", 0],
      ["another browser", 1],
    ] as const) {
      it(`forgets the other browsers when ${who} recovers the account, and sends ${emails} email when its new factor signs it in`, async () => {
        const { recovery } = await accountWithFactors();
        const known = await recordedBrowser();
        await recordedBrowser();
        const browser = emails === 0 ? known : testBrowser();

        const pendingDigest = await openPending();
        const challenge = await recoveryChallenge(pendingDigest);
        const recovered = await recoverWithCode(pendingDigest, {
          signatures: [
            {
              codeKeyId: challenge.codeKeys[0]!.id,
              signature: recovery.sign(TENANT, Buffer.from(challenge.challenge, "hex")),
            },
          ],
          browser,
          network: "203.0.113.9",
        });
        assert.deepEqual(await told(), { emails: 0, browsers: 1 - emails });

        const { ownerSession: finished } = await addApp(
          {
            kind: "recovery",
            recoverySessionId: recovered.recovery.recoverySessionId,
            tenantId: TENANT,
            browser,
          },
          null
        );
        assert.ok(finished, "the new factor signs the owner in");
        assert.deepEqual(await told(), { emails, browsers: 1 });
      });
    }

    it("forgets the other browsers before it checks the one that finishes a reset", async () => {
      await accountWithFactors();
      await recordedBrowser();
      // This cookie would silence the sign-in if the reset forgot the browsers after the check.
      await pool.query(
        "UPDATE exomem_tenants SET device_cookie_counts_until = now() WHERE id = $1",
        [TENANT]
      );
      const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const browser = testBrowser({
        deviceCookie: mintSignInDeviceCookie(TENANT, { now: dayAgo }),
      });
      const records: KeysSideRecords = { ...NO_KEYS_SIDE_RECORDS, wired: true };
      const pendingDigest = await openPending();
      const { resetId } = await startSignInReset({
        pendingDigest,
        deviceCookie: null,
        settings: RESET_ON,
        records,
      });
      await pool.query(
        `UPDATE exomem_sign_in_resets
         SET requested_at = requested_at - interval '8 days', due_at = due_at - interval '8 days',
             closes_at = closes_at - interval '8 days'
         WHERE id = $1`,
        [resetId]
      );
      await finishSignInReset({ browser, pendingDigest, settings: RESET_ON, records });
      assert.deepEqual(await told(), { emails: 1, browsers: 1 });
    });
  });

  describe("the sign-in reset end to end (add-sign-in-reset)", () => {
    const RESET_ON: SignInFactorSettings = { ...SETTINGS_ON, resetOn: true };
    // The keys side's records as they will read once its cell wires them: wired, lock off.
    const WIRED: KeysSideRecords = { ...NO_KEYS_SIDE_RECORDS, wired: true };

    /** The reset row's times shifted `shift` into the past, keeping every CHECK true. */
    async function ageReset(resetId: string, shift: string) {
      await pool.query(
        `UPDATE exomem_sign_in_resets
         SET requested_at = requested_at - $2::interval, due_at = due_at - $2::interval,
             closes_at = closes_at - $2::interval
         WHERE id = $1`,
        [resetId, shift]
      );
    }

    async function resetRow(resetId: string) {
      const { rows } = await pool.query("SELECT * FROM exomem_sign_in_resets WHERE id = $1", [
        resetId,
      ]);
      return rows[0]!;
    }

    function outboxKinds(): Promise<string[]> {
      return pool
        .query<{
          kind: string;
        }>("SELECT kind FROM exomem_email_outbox WHERE kind LIKE 'sign_in_reset%'")
        .then(({ rows }) => rows.map((row) => row.kind).sort());
    }

    it("starts on a pending sign-in, cancels when the owner signs in with a passkey, and sends both notices", async () => {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      await registerPasskey(
        fresh,
        {
          response: passkey.register(await passkeyRegistrationOptions(fresh, "passkey", RESET_ON)),
          name: "Laptop",
          kind: "passkey",
          recoveryCodeKey: codeKeyPair("recovery").input,
        },
        RESET_ON
      );
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      assert.deepEqual(await outboxKinds(), ["sign_in_reset_started"]);

      // The owner signs in with the passkey on another browser: the session trigger cancels.
      await signInWithPasskey(
        passkey.assert(await passkeyAuthenticationOptions({ purpose: "sign_in" }, RESET_ON)),
        RESET_ON,
        testBrowser()
      );
      const cancelled = await resetRow(started.resetId);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.cancel_reason, "factor_sign_in");
      assert.equal(cancelled.owner_proved, true);
      assert.equal(cancelled.notified_at, null);

      const result = await sweepSignInResets();
      assert.equal(result.endedNotified, 1);
      assert.deepEqual(await outboxKinds(), ["sign_in_reset_cancelled", "sign_in_reset_started"]);
      assert.notEqual((await resetRow(started.resetId)).notified_at, null);
      // The sweep is idempotent: a second run sends nothing again.
      await sweepSignInResets();
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind LIKE 'sign_in_reset%'"
        ),
        2
      );
    });

    it("finishes a due reset, ends the factor estate and the sessions, and lets the factorless account add a passkey", async () => {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      await registerPasskey(
        fresh,
        {
          response: passkey.register(await passkeyRegistrationOptions(fresh, "passkey", RESET_ON)),
          name: "Laptop",
          kind: "passkey",
          recoveryCodeKey: codeKeyPair("recovery").input,
        },
        RESET_ON
      );
      await addApp(fresh, null);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      await ageReset(started.resetId, "8 days");

      const finished = await finishSignInReset({
        browser: testBrowser(),
        pendingDigest: pending,
        settings: RESET_ON,
        records: WIRED,
      });
      assert.equal(finished.tenantId, TENANT);
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "finished");
      assert.ok(reset.ended_at);
      // Every passkey revoked with the reset's cause; the app, code keys and sessions ended.
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_passkeys WHERE revoked_at IS NOT NULL AND revoked_cause = 'reset'"
        ),
        1
      );
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_passkeys WHERE revoked_at IS NULL"),
        0
      );
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_totp_authenticators WHERE removed_at IS NULL"
        ),
        0
      );
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_code_keys WHERE revoked_at IS NULL"),
        0
      );
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_sign_in_pending"), 0);
      // Exactly one live session: the finish's own, signed in on the emailed code.
      const sessions = await pool.query<{ id: string; auth_methods: string[] }>(
        "SELECT id, auth_methods FROM exomem_sessions WHERE revoked_at IS NULL"
      );
      assert.deepEqual(sessions.rows, [{ id: finished.sessionId, auth_methods: ["email_code"] }]);

      // The account without a factor enrols one straight away on the finish's session.
      const actor: FactorActor = {
        kind: "owner",
        sessionId: finished.sessionId,
        tenantId: TENANT,
        userId: USER,
        reviewer: false,
      };
      const next = new SoftwarePasskey();
      await registerPasskey(
        actor,
        {
          response: next.register(await passkeyRegistrationOptions(actor, "passkey", RESET_ON)),
          name: "Replacement",
          kind: "passkey",
          // The reset's revoked key took version 1; the next key numbers up.
          recoveryCodeKey: codeKeyPair("recovery", 2).input,
        },
        RESET_ON
      );
      assert.equal(
        await count("SELECT count(*)::int AS n FROM exomem_passkeys WHERE revoked_at IS NULL"),
        1
      );

      await sweepSignInResets();
      assert.deepEqual(await outboxKinds(), ["sign_in_reset_finished", "sign_in_reset_started"]);
    });

    it("refuses a passkey sign-in that waited on a finish's tenant lock — the locked lookup rechecks revocation", async () => {
      const fresh = await ownerSession(["email_code"]);
      const passkey = new SoftwarePasskey();
      await registerPasskey(
        fresh,
        {
          response: passkey.register(await passkeyRegistrationOptions(fresh, "passkey", RESET_ON)),
          name: "Laptop",
          kind: "passkey",
          recoveryCodeKey: codeKeyPair("recovery").input,
        },
        RESET_ON
      );
      // The assertion is minted before the lock, so the sign-in races the finish: its locked
      // lookup waits on the finish's tenant row, then finds the passkey revoked.
      const response = passkey.assert(
        await passkeyAuthenticationOptions({ purpose: "sign_in" }, RESET_ON)
      );
      const finish = await pool.connect();
      try {
        await finish.query("BEGIN");
        await finish.query("SELECT 1 FROM exomem_tenants WHERE id = $1 FOR UPDATE", [TENANT]);
        await finish.query(
          "UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'reset' WHERE tenant_id = $1 AND revoked_at IS NULL",
          [TENANT]
        );
        const signIn = signInWithPasskey(response, RESET_ON, testBrowser());
        await waitUntilBlocked("exomem:find-passkey-lock-tenant");
        await finish.query("COMMIT");
        await assert.rejects(signIn, { code: "PASSKEY_UNKNOWN" });
      } finally {
        await finish.query("ROLLBACK").catch(() => {});
        finish.release();
      }
    });

    it("expires a reset whose window closed and tells the owner once", async () => {
      // A reset needs a factor to reset: an account without one cannot start.
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      await ageReset(started.resetId, "15 days");

      const result = await sweepSignInResets();
      assert.equal(result.expired, 1);
      assert.equal(result.endedNotified, 1);
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "expired");
      assert.ok(reset.ended_at);
      assert.ok(reset.notified_at);
      assert.deepEqual(await outboxKinds(), ["sign_in_reset_expired", "sign_in_reset_started"]);
      // An expired reset frees the slot for a new wait, and the sweep sends nothing again.
      await sweepSignInResets();
      assert.equal(
        await count(
          "SELECT count(*)::int AS n FROM exomem_email_outbox WHERE kind LIKE 'sign_in_reset%'"
        ),
        2
      );
      const again = await startSignInReset({
        pendingDigest: await openPending(),
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      assert.equal((await resetRow(again.resetId)).state, "waiting");
    });

    it("refuses start and finish while the setting is off, and never refuses a cancel", async () => {
      const fresh = await ownerSession(["email_code"]);
      const { secretText } = await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();

      await assert.rejects(
        startSignInReset({
          pendingDigest: pending,
          deviceCookie: null,
          settings: SETTINGS_ON,
          records: WIRED,
        }),
        { code: "NOT_FOUND" }
      );

      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      await assert.rejects(
        finishSignInReset({
          browser: testBrowser(),
          pendingDigest: pending,
          settings: SETTINGS_ON,
          records: WIRED,
        }),
        { code: "NOT_FOUND" }
      );

      // A waiting reset cancels under the setting off too: the cancel paths never read it.
      await checkAppInSession(fresh, appCode(secretText, 1), RING);
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "cancelled");
      assert.equal(reset.cancel_reason, "factor_check");
      // Home's card shows the owner-proved cancel with when it was asked, when it ended and how.
      const card = (await readSecurityCard(fresh)).card;
      assert.equal(card.reset?.state, "cancelled");
      if (card.reset?.state === "cancelled") {
        assert.equal(card.reset.cancelReason, "factor_check");
        assert.equal(new Date(card.reset.requestedAt).getTime(), reset.requested_at.getTime());
        assert.equal(new Date(card.reset.endedAt).getTime(), reset.ended_at.getTime());
        assert.equal(
          new Date(card.reset.blockedUntil).getTime(),
          reset.ended_at.getTime() + SIGN_IN_RESET_BLOCK_MS,
          "the card names when the block ends"
        );
      }
      // The cancel's notice goes out with the setting off as well.
      await sweepSignInResets();
      assert.deepEqual(await outboxKinds(), ["sign_in_reset_cancelled", "sign_in_reset_started"]);
    });

    it("commits the lock cancel, then refuses the finish", async () => {
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });

      const LOCKED: KeysSideRecords = { ...WIRED, lockOn: async () => true };
      await assert.rejects(
        finishSignInReset({
          browser: testBrowser(),
          pendingDigest: pending,
          settings: RESET_ON,
          records: LOCKED,
        }),
        { code: "SIGN_IN_RESET_LOCKED" }
      );
      // The cancel committed before the refusal: the row ended with the lock's reason.
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "cancelled");
      assert.equal(reset.cancel_reason, "lock");
      assert.equal(reset.owner_proved, false);
      assert.ok(reset.ended_at);
    });

    it("refuses the finish without cancelling when the keys-side records are unwired", async () => {
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });

      await assert.rejects(
        finishSignInReset({
          browser: testBrowser(),
          pendingDigest: pending,
          settings: RESET_ON,
          records: NO_KEYS_SIDE_RECORDS,
        }),
        { code: "SIGN_IN_RESET_UNWIRED" }
      );
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "waiting");
      assert.equal(reset.cancel_reason, null);
      assert.equal(reset.ended_at, null);
    });

    it("cancels by a factor check in the session, and only that — the mailbox alone cancels nothing", async () => {
      // Home's waiting card offers a factor check, which cancels by trigger. The first factor
      // ended the session that had proved only the mailbox, so only the factor's session sees it.
      const mailboxOnly = await ownerSession(["email_code"]);
      const factorHolder = await ownerSession(["email_code"]);
      const { secretText } = await addApp(factorHolder, codeKeyPair("recovery").input);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      await assert.rejects(readSecurityCard(mailboxOnly), { code: "EXOMEM_SESSION_INVALID" });
      assert.equal((await readSecurityCard(factorHolder)).card.reset?.state, "waiting");

      await checkAppInSession(factorHolder, appCode(secretText, 1), RING);
      const cancelled = await resetRow(started.resetId);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.cancel_reason, "factor_check");
      assert.equal(cancelled.owner_proved, true);
      const { rows } = await pool.query<{ blocked: Date | null }>(
        "SELECT sign_in_reset_blocked_at AS blocked FROM exomem_tenants WHERE id = $1",
        [TENANT]
      );
      assert.ok(rows[0]!.blocked, "the owner-proved cancel blocked new starts");
    });

    it("cancels by the typed email and two consecutive app codes, and never counts a miss toward the app lock", async () => {
      const fresh = await ownerSession(["email_code"]);
      const { secretText } = await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });

      // A wrong pair, an unknown address and a real address get the same refusal. The app's
      // consecutive-misses counter does not move: this path draws the address's limiter alone.
      for (const [email, network] of [
        [EMAIL, "cancel-app-wrong"],
        ["ghost@example.com", "cancel-app-ghost"],
      ]) {
        await assert.rejects(
          cancelResetByAppCode(email, { code: "000000", nextCode: "000001", network }, RING),
          { code: "FACTOR_REFUSED" }
        );
      }
      // A right first code with a wrong second is the same refusal, and no step is spent.
      await assert.rejects(
        cancelResetByAppCode(
          EMAIL,
          { code: appCode(secretText, 1), nextCode: "000000", network: "cancel-app-half" },
          RING
        ),
        { code: "FACTOR_REFUSED" }
      );
      const misses = await pool.query<{ consecutive_misses: number }>(
        "SELECT consecutive_misses FROM exomem_totp_authenticators WHERE tenant_id = $1",
        [TENANT]
      );
      assert.equal(misses.rows[0]!.consecutive_misses, 0);

      // The right pair cancels, and it is the owner's proof. The enrolment's own confirm spent
      // this time step under the replay rule, so the pair starts at the next step's.
      const outcome = await cancelResetByAppCode(
        EMAIL,
        {
          code: appCode(secretText, 1),
          nextCode: appCode(secretText, 2),
          network: "cancel-app-right",
        },
        RING
      );
      assert.equal(outcome, "cancelled");
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "cancelled");
      assert.equal(reset.cancel_reason, "app_code");
      assert.equal(reset.owner_proved, true);
      // The same refusal for a reset that is already over: nothing else is observable.
      await assert.rejects(
        cancelResetByAppCode(
          EMAIL,
          {
            code: appCode(secretText, 3),
            nextCode: appCode(secretText, 4),
            network: "cancel-app-ended",
          },
          RING
        ),
        { code: "FACTOR_REFUSED" }
      );
    });

    it("cancels by the typed email and a code-key signature, faking the challenge for unknown addresses", async () => {
      const recovery = codeKeyPair("recovery");
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, recovery.input);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });

      // An unknown address gets the same answer as a real one: the fixed version set, a same-
      // shape challenge and an opaque tenant id — never the account's own keys or versions.
      const fake = await resetCancelCodeChallenge("ghost@example.com");
      const { challenge, codeKeys, tenantId } = await resetCancelCodeChallenge(EMAIL);
      assert.deepEqual(fake.codeKeys, codeKeys);
      // An unknown address answers identically however its case is typed.
      assert.equal((await resetCancelCodeChallenge("Ghost@Example.COM")).tenantId, fake.tenantId);
      assert.equal(codeKeys.length, 128);
      assert.notEqual(fake.tenantId, TENANT);
      assert.equal(tenantId, TENANT);
      await assert.rejects(
        cancelResetByCodeKey("ghost@example.com", {
          challenge: fake.challenge,
          signatures: [{ version: 1, signature: randomBytes(64) }],
        }),
        { code: "FACTOR_REFUSED" }
      );

      // The client signs the SHA-256 digest of the base64url challenge, as the recovery session does.
      const digest = digestSecret(Buffer.from(challenge, "base64url"));
      const outcome = await cancelResetByCodeKey(EMAIL, {
        challenge,
        signatures: [{ version: 1, signature: recovery.sign(tenantId, digest) }],
      });
      assert.equal(outcome, "cancelled");
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "cancelled");
      assert.equal(reset.cancel_reason, "code_key");
      assert.equal(reset.owner_proved, true);
      // With no reset waiting, the same address still gets the same tenant id, so asking again
      // never shows whether a reset waits. The case the address was typed in never changes it.
      const again = await resetCancelCodeChallenge(EMAIL);
      assert.equal(again.tenantId, tenantId);
      const wrongCase = await resetCancelCodeChallenge(EMAIL.toUpperCase());
      assert.equal(wrongCase.tenantId, tenantId);
    });

    it("refuses a reset on an invitation's pending sign-in — it proved no emailed code", async () => {
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, codeKeyPair("recovery").input);
      // An invitation's pending proves the invite, never the mailbox: `invite_digest` keeps it
      // out of `pendingForReset`, so neither the start nor the finish rides on it.
      const pendingDigest = randomBytes(32);
      await openInvitationSecondStep({
        tenantId: TENANT,
        inviteDigest: randomBytes(32),
        formNonce: null,
        pendingDigest,
      });
      const invitePending = await pool.query<{ invite: Buffer | null }>(
        "SELECT invite_digest AS invite FROM exomem_sign_in_pending WHERE secret_digest = $1",
        [pendingDigest]
      );
      assert.ok(invitePending.rows[0]!.invite, "the invitation's pending carries its marker");

      await assert.rejects(
        startSignInReset({ pendingDigest, deviceCookie: null, settings: RESET_ON, records: WIRED }),
        { code: "SECOND_STEP_INVALID" }
      );
      await assert.rejects(
        finishSignInReset({
          browser: testBrowser(),
          pendingDigest,
          settings: RESET_ON,
          records: WIRED,
        }),
        { code: "SECOND_STEP_INVALID" }
      );
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_sign_in_resets"), 0);
      // The emailed-code pending still works: the refusal came from the marker alone.
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      assert.equal((await resetRow(started.resetId)).state, "waiting");
    });

    it("still cancels a right code-key proof after the network's miss bucket is spent", async () => {
      const recovery = codeKeyPair("recovery");
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, recovery.input);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      // A code key is a 128-bit secret, so its proof draws no lane at all: wrong proofs get
      // the plain refusal however many run, and a right proof always cancels.
      for (let miss = 0; miss < 3; miss += 1) {
        await assert.rejects(
          cancelResetByCodeKey(EMAIL, {
            challenge: (await resetCancelCodeChallenge(EMAIL)).challenge,
            signatures: [{ version: 1, signature: randomBytes(64) }],
          }),
          { code: "FACTOR_REFUSED" }
        );
      }
      const { challenge, tenantId } = await resetCancelCodeChallenge(EMAIL);
      const digest = digestSecret(Buffer.from(challenge, "base64url"));
      const outcome = await cancelResetByCodeKey(EMAIL, {
        challenge,
        signatures: [{ version: 1, signature: recovery.sign(tenantId, digest) }],
      });
      assert.equal(outcome, "cancelled");
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "cancelled");
      assert.equal(reset.cancel_reason, "code_key");
      assert.equal(reset.owner_proved, true);
    });

    it("bounds the app pair's tries by network plus the typed address, not the network alone", async () => {
      const fresh = await ownerSession(["email_code"]);
      const { secretText } = await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();
      await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      const network = "198.51.100.23";
      const rule = EXOMEM_RATE_LIMITS.signInResetAppNetwork;

      // One typed address's bucket on this network spent: only that address hears the limiter —
      // normalised, so the case it was typed in shares it — and the account's own address and a
      // right pair are untouched.
      for (let taken = 0; taken < 30; taken += 1) {
        assert.ok(await takeExomemRateLimit(rule, `${network} ghost@example.com`));
      }
      await assert.rejects(
        cancelResetByAppCode(
          "Ghost@Example.COM",
          { code: "000000", nextCode: "000001", network },
          RING
        ),
        { code: "RATE_LIMITED" }
      );
      await assert.rejects(
        cancelResetByAppCode(EMAIL, { code: "000000", nextCode: "000001", network }, RING),
        { code: "FACTOR_REFUSED" }
      );
      // The enrolment's own confirm spent this time step under the replay rule, so the pair
      // starts at the next step's.
      const outcome = await cancelResetByAppCode(
        EMAIL,
        { code: appCode(secretText, 1), nextCode: appCode(secretText, 2), network },
        RING
      );
      assert.equal(outcome, "cancelled");
    });

    it("prunes ended rows older than thirty days once their notice is sent", async () => {
      const fresh = await ownerSession(["email_code"]);
      const { secretText } = await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      await checkAppInSession(fresh, appCode(secretText, 1), RING);

      // Ended forty days ago with its notice sent: the prune lane deletes it.
      await pool.query(
        `UPDATE exomem_sign_in_resets
         SET requested_at = requested_at - interval '40 days',
             due_at = due_at - interval '40 days',
             closes_at = closes_at - interval '40 days',
             ended_at = now() - interval '40 days',
             notified_at = now() - interval '40 days'
         WHERE id = $1`,
        [started.resetId]
      );
      // A recently ended row with no notice sent stays.
      await pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, requested_at, due_at, closes_at, ended_at, cancel_reason)
         VALUES ($1, 'cancelled', now() - interval '200 hours', now() - interval '32 hours',
                 now() + interval '136 hours', now(), 'factor_check')`,
        [TENANT]
      );
      // A finished row keeps its record for good, however old: it is the record of a takeover.
      await pool.query(
        `INSERT INTO exomem_sign_in_resets
           (tenant_id, state, requested_at, due_at, closes_at, ended_at, notified_at)
         VALUES ($1, 'finished', now() - interval '40 days', now() - interval '40 days' + interval '168 hours',
                 now() - interval '40 days' + interval '336 hours', now() - interval '40 days', now() - interval '40 days')`,
        [TENANT]
      );
      // While the block stands, the owner-proved cancelled row stays: Home's blocked card reads it.
      let result = await sweepSignInResets();
      assert.equal(result.pruned, 0);
      assert.ok(await resetRow(started.resetId));
      // Once the block lifts, the old row prunes; the fresh cancel and the finished row stay.
      await pool.query("UPDATE exomem_tenants SET sign_in_reset_blocked_at = NULL WHERE id = $1", [
        TENANT,
      ]);
      result = await sweepSignInResets();
      assert.equal(result.pruned, 1);
      assert.equal(await resetRow(started.resetId), undefined);
      assert.equal(await count("SELECT count(*)::int AS n FROM exomem_sign_in_resets"), 2);
    });

    it("blocks new starts after an owner-proved cancel until an owner lifts the block or the email changes", async () => {
      const fresh = await ownerSession(["email_code"]);
      const { secretText } = await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();
      await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      await checkAppInSession(fresh, appCode(secretText, 1), RING);

      const view = await interactiveTransaction((tx) => readStepReset(tx, TENANT, true));
      assert.equal(view.kind, "blocked");
      if (view.kind === "blocked") {
        const until = new Date(view.until).getTime();
        assert.ok(
          until > Date.now() + 179 * 24 * 60 * 60 * 1000,
          "the block's end is named ~180 days out"
        );
        assert.ok(
          until < Date.now() + 181 * 24 * 60 * 60 * 1000,
          "the block's end is ~180 days out"
        );
      }
      const blockedStart = await openPending();
      await assert.rejects(
        startSignInReset({
          pendingDigest: blockedStart,
          deviceCookie: null,
          settings: RESET_ON,
          records: WIRED,
        }),
        { code: "SIGN_IN_RESET_BLOCKED" }
      );

      // The check that cancelled is still fresh, so the lift passes; a start works again.
      await allowSignInReset(fresh);
      const lifted = await interactiveTransaction((tx) => readStepReset(tx, TENANT, true, WIRED));
      assert.equal(lifted.kind, "startable");

      // A session with no fresh check cannot lift: the mailbox's word alone lifts nothing.
      await pool.query("UPDATE exomem_tenants SET sign_in_reset_blocked_at = now() WHERE id = $1", [
        TENANT,
      ]);
      await pool.query(
        "UPDATE exomem_sessions SET factor_checked_at = now() - interval '16 minutes' WHERE id = $1",
        [fresh.sessionId]
      );
      await assert.rejects(allowSignInReset(fresh), { code: "NOT_FOUND" });
      await pool.query("UPDATE exomem_sessions SET factor_checked_at = now() WHERE id = $1", [
        fresh.sessionId,
      ]);
      await allowSignInReset(fresh);
      assert.equal(
        (
          await pool.query<{ blocked: Date | null }>(
            "SELECT sign_in_reset_blocked_at AS blocked FROM exomem_tenants WHERE id = $1",
            [TENANT]
          )
        ).rows[0]!.blocked,
        null
      );

      // And a confirmed account-email change lifts the block in its own transaction.
      await pool.query("UPDATE exomem_tenants SET sign_in_reset_blocked_at = now() WHERE id = $1", [
        TENANT,
      ]);
      const token = generateExternalToken();
      await pool.query(
        `INSERT INTO exomem_email_changes (tenant_id, original_email, proposed_email, confirmation_digest, cancellation_digest, expires_at)
         VALUES ($1, $2, 'moved@example.com', $3, $4, now() + interval '1 hour')`,
        [TENANT, EMAIL, tokenDigest(token)!, randomBytes(32)]
      );
      const outcome = await completeExomemEmailChange("confirm", token);
      assert.equal(outcome.state, "confirmed");
      const { rows } = await pool.query<{ blocked: Date | null }>(
        "SELECT sign_in_reset_blocked_at AS blocked FROM exomem_tenants WHERE id = $1",
        [TENANT]
      );
      assert.equal(rows[0]!.blocked, null, "the confirmed email change lifted the block");
    });

    it("lets a start through once the block is older than its span", async () => {
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, codeKeyPair("recovery").input);
      await pool.query(
        "UPDATE exomem_tenants SET sign_in_reset_blocked_at = now() - interval '181 days' WHERE id = $1",
        [TENANT]
      );

      const view = await interactiveTransaction((tx) => readStepReset(tx, TENANT, true, WIRED));
      assert.equal(view.kind, "startable", "an aged-out block no longer shows");
      const card = await readSecurityCard(fresh);
      assert.equal(
        card.card.reset,
        null,
        "Home stops showing the blocked card once the block ages out"
      );

      const pending = await openPending();
      const started = await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      assert.ok(started.resetId, "a start passes an aged-out block");
    });

    it("hides the start offer while the records are not wired, but still shows the wait", async () => {
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, codeKeyPair("recovery").input);
      const pending = await openPending();

      // Unwired records gate the start exactly like Home's `resetAvailable`: the step offers
      // "none" — never a start the keys side cannot honour.
      const unwired = await interactiveTransaction((tx) =>
        readStepReset(tx, TENANT, true, NO_KEYS_SIDE_RECORDS)
      );
      assert.equal(unwired.kind, "none");

      await startSignInReset({
        pendingDigest: pending,
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      const waiting = await interactiveTransaction((tx) =>
        readStepReset(tx, TENANT, true, NO_KEYS_SIDE_RECORDS)
      );
      assert.equal(waiting.kind, "waiting");
    });

    it("leaves a finished reset finished when the expiry lane meets the finish's row lock", async () => {
      // The expiry picks its candidates FOR UPDATE SKIP LOCKED: a row a finish holds mid-commit
      // is skipped, never overwritten after the finish lands.
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, codeKeyPair("recovery").input);
      const started = await startSignInReset({
        pendingDigest: await openPending(),
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      await ageReset(started.resetId, "15 days");

      const finisher = await pool.connect();
      try {
        await finisher.query("BEGIN");
        await finisher.query("SELECT id FROM exomem_sign_in_resets WHERE id = $1 FOR UPDATE", [
          started.resetId,
        ]);
        const result = await sweepSignInResets();
        assert.equal(result.expired, 0, "the lane skips the row the finish holds");
        await finisher.query(
          "UPDATE exomem_sign_in_resets SET state = 'finished', ended_at = now() WHERE id = $1",
          [started.resetId]
        );
        await finisher.query("COMMIT");
      } finally {
        await finisher.query("ROLLBACK").catch(() => {});
        finisher.release();
      }
      const reset = await resetRow(started.resetId);
      assert.equal(reset.state, "finished");
    });

    it("sends no reminder for a reset cancelled between selection and mark", async () => {
      // The mark rechecks the state it was selected under before its email enqueues, so a reset
      // that ended in between gets its real ended notice and no reminder.
      const fresh = await ownerSession(["email_code"]);
      await addApp(fresh, codeKeyPair("recovery").input);
      const started = await startSignInReset({
        pendingDigest: await openPending(),
        deviceCookie: null,
        settings: RESET_ON,
        records: WIRED,
      });
      await ageReset(started.resetId, "6.5 days"); // due in twelve hours: remindable

      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM exomem_sign_in_resets WHERE id = $1 FOR UPDATE", [
          started.resetId,
        ]);
        const sweep = sweepSignInResets();
        await waitUntilBlocked("exomem:sign-in-reset-sweep-remind ");
        await holder.query(
          `UPDATE exomem_sign_in_resets
           SET state = 'cancelled', cancel_reason = 'factor_check', ended_at = now() WHERE id = $1`,
          [started.resetId]
        );
        await holder.query("COMMIT");
        const result = await sweep;
        assert.equal(result.reminded, 0, "the mark recheck failed on the cancelled row");
        assert.equal(result.endedNotified, 1, "the cancel still gets its notice");
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
      }
      assert.deepEqual(await outboxKinds(), ["sign_in_reset_cancelled", "sign_in_reset_started"]);
      assert.equal((await resetRow(started.resetId)).reminded_at, null);
    });
  });
});
