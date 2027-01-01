import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { Secret, TOTP } from "otpauth";
import { applyMigrations } from "../../../../scripts/migrate";
import {
  ceremonyArgumentHash,
  ceremonyProofMessage,
  type CeremonyArguments,
  type CeremonyOperation,
  type CeremonyProof,
} from "../ceremony-proof";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { RECOVERY_CSRF_COOKIE, RECOVERY_SESSION_COOKIE } from "../renamed-cookies";
import { digestSecret, generateExternalToken } from "../security";
import type { FactorActor } from "../sign-in-factor-state";
import { issueTenantLockChallenge } from "../tenant-lock";
import { mintTotpSecret, sealTotpSecret } from "../totp";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";
import type { SoftwarePasskey } from "./software-passkey";

process.env.EXOMEM_CONTROL_PLANE_KEY ||= Buffer.alloc(32, 11).toString("base64url");
const grantKeys = generateKeyPairSync("ed25519");
process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY ||= grantKeys.privateKey
  .export({ format: "pem", type: "pkcs8" })
  .toString();
process.env.EXOMEM_TENANT_LOCK = "true";
process.env.EXOMEM_SIGN_IN_FACTORS = "on";
process.env.EXOMEM_PUBLIC_BASE_URL = "https://app.example.test";
process.env.EXOMEM_PASSKEY_RP_ID = "app.example.test";
process.env.EXOMEM_PASSKEY_ORIGINS = "https://app.example.test";
process.env.EXOMEM_TOTP_SEED_KEYS ||= `k1:${Buffer.alloc(32, 5).toString("base64url")}`;
process.env.CONFIRM_ENDSTATE_CLOUD_RELEASE_A = "yes";

export const LOCK_TEST_IDS = {
  user: "33333333-3333-4333-8333-333333333333",
  tenant: "44444444-4444-4444-8444-444444444444",
  session: "55555555-5555-4555-8555-555555555555",
  cell: "aaaaaaaaaaaaaaaa",
  otherCell: "bbbbbbbbbbbbbbbb",
};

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

function rawPublicKey(key: KeyObject): Buffer {
  return Buffer.from(key.export({ format: "der", type: "spki" })).subarray(-32);
}

export type LockTestContext = {
  pool: Pool;
  actor: Extract<FactorActor, { kind: "owner" }>;
  ceremonyKeys: { publicKey: KeyObject; privateKey: KeyObject };
  ceremonyPublicKey: string;
  cookie: string;
  csrf: string;
  recoveryCookie: string;
  recoveryCsrf: string;
  close: () => Promise<void>;
  reset: () => Promise<void>;
  issue: <O extends CeremonyOperation>(
    operation: O,
    args: CeremonyArguments[O],
    cell?: string
  ) => Promise<{ challenge: string; expiresAt: string; sessionId: string }>;
  proofFor: <O extends CeremonyOperation>(input: {
    op: O;
    args: CeremonyArguments[O];
    cell?: string;
    challenge: string;
  }) => CeremonyProof;
  browserRequest: (method: string, path: string, body?: unknown, recovery?: boolean) => Request;
  addCodeKey: (
    kind: "recovery" | "contact",
    version?: number
  ) => Promise<{ id: string; kind: "recovery" | "contact"; version: number; publicKey: string }>;
  insertCeremonyKey: (cell?: string) => Promise<void>;
  insertPasskey: (
    passkey: SoftwarePasskey,
    options?: { attachment?: "platform" | "cross-platform"; transports?: string[]; aaguid?: string }
  ) => Promise<void>;
  insertTotp: (locked?: boolean) => Promise<Buffer>;
  insertEmailCheck: () => Promise<void>;
  enableDirectly: (cell?: string) => Promise<void>;
};

export function totpTestCode(secret: Buffer, when = new Date()): string {
  return TOTP.generate({
    secret: new Secret({ buffer: Uint8Array.from(secret).buffer }),
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    timestamp: when.getTime(),
  });
}

export function lockCiphertext(): Buffer {
  return Buffer.concat([Buffer.from([1]), randomBytes(60)]);
}

export async function createLockTestContext(
  databaseUrl: string,
  schema: string
): Promise<LockTestContext> {
  await ensureExomemPostgresTestExtensions(databaseUrl);
  const admin = new Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.end();
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("options", `-c search_path=${schema},public`);
  await applyMigrations({ databaseUrl: scoped.toString() });
  scoped.searchParams.set("application_name", schema);
  const pool = new Pool({ connectionString: scoped.toString(), max: 8 });

  async function interactiveTransaction<T>(callback: (tx: ExomemSql) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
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

  __setExomemSqlForTests(taggedSql(pool));
  __setExomemTransactionForTests(interactiveTransaction);

  const ceremonyKeys = generateKeyPairSync("ed25519");
  const ceremonyPublicKey = rawPublicKey(ceremonyKeys.publicKey).toString("hex");
  const actor = {
    kind: "owner" as const,
    sessionId: LOCK_TEST_IDS.session,
    tenantId: LOCK_TEST_IDS.tenant,
    userId: LOCK_TEST_IDS.user,
    reviewer: false,
  };
  const cookie = generateExternalToken();
  const csrf = generateExternalToken();
  const recoveryCookie = generateExternalToken();
  const recoveryCsrf = generateExternalToken();

  async function reset() {
    await pool.query("TRUNCATE TABLE exomem_users, users CASCADE");
    // Rate-limit buckets hang off no user: a budget one case spends would refuse the next.
    await pool.query("TRUNCATE TABLE exomem_rate_limit_buckets");
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'lock-tests@example.com')", [
      LOCK_TEST_IDS.user,
    ]);
    await pool.query(
      "INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')",
      [LOCK_TEST_IDS.tenant, LOCK_TEST_IDS.user]
    );
    await pool.query(
      `INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at, auth_methods)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', ARRAY['email_code'])`,
      [
        LOCK_TEST_IDS.session,
        LOCK_TEST_IDS.user,
        LOCK_TEST_IDS.tenant,
        digestSecret(cookie),
        digestSecret(csrf),
      ]
    );
    await pool.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)",
      [LOCK_TEST_IDS.cell, LOCK_TEST_IDS.tenant]
    );
  }

  function proofFor<O extends CeremonyOperation>(input: {
    op: O;
    args: CeremonyArguments[O];
    cell?: string;
    challenge: string;
  }): CeremonyProof {
    const iat = Math.floor(Date.now() / 1000) - 1;
    const exp = iat + 240;
    const message = ceremonyProofMessage({
      op: input.op,
      argumentHash: ceremonyArgumentHash(input.op, input.args),
      cell: input.cell ?? LOCK_TEST_IDS.cell,
      sessionId: LOCK_TEST_IDS.session,
      challenge: input.challenge,
      iat,
      exp,
    });
    return {
      challenge: input.challenge,
      iat,
      exp,
      signature: sign(null, message, ceremonyKeys.privateKey).toString("base64url"),
    };
  }

  return {
    pool,
    actor,
    ceremonyKeys,
    ceremonyPublicKey,
    cookie,
    csrf,
    recoveryCookie,
    recoveryCsrf,
    reset,
    close: async () => {
      __setExomemSqlForTests(null);
      __setExomemTransactionForTests(null);
      await pool.end();
    },
    issue: (operation, args, cell = LOCK_TEST_IDS.cell) =>
      issueTenantLockChallenge(actor, {
        cellId: cell,
        operation: operation as never,
        arguments: args as never,
      }),
    proofFor,
    browserRequest: (method, path, body, recovery = false) =>
      new Request(`https://app.example.test${path}`, {
        method,
        headers: {
          cookie: recovery
            ? `${RECOVERY_SESSION_COOKIE.name}=${recoveryCookie}; ${RECOVERY_CSRF_COOKIE.name}=${recoveryCsrf}`
            : `exomem_session=${cookie}; exomem_csrf=${csrf}`,
          origin: "https://app.example.test",
          host: "app.example.test",
          "x-exomem-csrf": recovery ? recoveryCsrf : csrf,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    addCodeKey: async (kind, version = 1) => {
      const key = { kind, version, publicKey: randomBytes(32).toString("hex") };
      const inserted = await pool.query(
        "INSERT INTO exomem_code_keys (tenant_id, kind, version, public_key) VALUES ($1, $2, $3, $4) RETURNING id",
        [LOCK_TEST_IDS.tenant, kind, version, Buffer.from(key.publicKey, "hex")]
      );
      return { id: inserted.rows[0]!.id as string, ...key };
    },
    insertCeremonyKey: async (cell = LOCK_TEST_IDS.cell) => {
      await pool.query(
        `INSERT INTO exomem_tenant_lock_keys (cell_id, tenant_id, ceremony_public_key, ceremony_key_registered_at, key_check_value, root_key_version, warning_acknowledged_at)
         VALUES ($1, $2, $3, now(), $4, 1, now())`,
        [cell, LOCK_TEST_IDS.tenant, Buffer.from(ceremonyPublicKey, "hex"), randomBytes(16)]
      );
    },
    insertPasskey: async (passkey, options = {}) => {
      await pool.query(
        `INSERT INTO exomem_passkeys (tenant_id, credential_id, public_key, algorithm, sign_count, transports, aaguid, attachment, backup_eligible, backup_state, user_verified, prf_enabled, name)
         VALUES ($1, $2, $3, -7, 0, $4, $5, $6, false, false, true, 'yes', 'lock test key')`,
        [
          LOCK_TEST_IDS.tenant,
          passkey.credentialId,
          passkey.cosePublicKey(),
          options.transports ?? ["internal"],
          options.aaguid ?? "00000000-0000-0000-0000-000000000000",
          options.attachment ?? null,
        ]
      );
    },
    insertTotp: async (locked = false) => {
      const secret = mintTotpSecret();
      const authenticatorId = randomUUID();
      const envelope = sealTotpSecret(secret, {
        tenantId: LOCK_TEST_IDS.tenant,
        authenticatorId,
      });
      await pool.query(
        `INSERT INTO exomem_totp_authenticators (id, tenant_id, secret_envelope, confirmed_at, locked_at)
         VALUES ($1, $2, $3, now(), ${locked ? "now()" : "NULL"})`,
        [authenticatorId, LOCK_TEST_IDS.tenant, JSON.stringify(envelope)]
      );
      return secret;
    },
    insertEmailCheck: async () => {
      await pool.query(
        "INSERT INTO exomem_session_email_checks (session_id, code_digest, expires_at, passed_at) VALUES ($1, $2, now() + interval '10 minutes', now())",
        [LOCK_TEST_IDS.session, randomBytes(32)]
      );
    },
    enableDirectly: async (cell = LOCK_TEST_IDS.cell) => {
      await pool.query(
        "UPDATE exomem_tenant_lock_keys SET first_tenant_locked_statement_at = now(), mode_statement_generation = 1, enable_notice_queued_at = now() WHERE cell_id = $1",
        [cell]
      );
    },
  };
}
