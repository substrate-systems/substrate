import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { jwtVerify } from "jose";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import {
  ceremonyArgumentHash,
  ceremonyProofMessage,
  keysSideRecords,
  type CeremonyArguments,
  type CeremonyOperation,
  type CeremonyProof,
} from "../ceremony-proof";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import {
  issueTenantLockChallenge,
  registerTenantLockCeremonyKey,
  signFirstTenantLockedStatement,
} from "../tenant-lock";
import { enrolLockWrap } from "../tenant-lock-wraps";
import { verifyCodeKeySignatures } from "../code-keys";
import { codeChallengeMessage } from "../code-key-derivation";
import * as keysSide from "../sign-in-factors";
import { mintTotpSecret, sealTotpSecret } from "../totp";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// Migration 0117's mapping, indexes, registration proof and first-statement gate against real
// PostgreSQL. The proof bytes are the ones ceremony-proof.ts pins; no route or UI is involved.

process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 11).toString("base64url");
process.env.EXOMEM_TENANT_LOCK = "true";
process.env.EXOMEM_TOTP_SEED_KEYS ||= `k1:${Buffer.alloc(32, 5).toString("base64url")}`;
const grantKeys = generateKeyPairSync("ed25519");
process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY = grantKeys.privateKey
  .export({ format: "pem", type: "pkcs8" })
  .toString();

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const USER = "33333333-3333-4333-8333-333333333333";
const TENANT = "44444444-4444-4444-8444-444444444444";
const SESSION = "55555555-5555-4555-8555-555555555555";
const CELL = "aaaaaaaaaaaaaaaa";
const NEW_CELL = "bbbbbbbbbbbbbbbb";
const RECIPIENT = "age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2z";
const actor = {
  kind: "owner" as const,
  sessionId: SESSION,
  tenantId: TENANT,
  userId: USER,
  reviewer: false,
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

function proofFor<O extends CeremonyOperation>(
  privateKey: KeyObject,
  input: {
    op: O;
    args: CeremonyArguments[O];
    cell?: string;
    session?: string;
    challenge: string;
    iat?: number;
    exp?: number;
  }
): CeremonyProof {
  const iat = input.iat ?? Math.floor(Date.now() / 1000) - 1;
  const exp = input.exp ?? iat + 240;
  const message = ceremonyProofMessage({
    op: input.op,
    argumentHash: ceremonyArgumentHash(input.op, input.args),
    cell: input.cell ?? CELL,
    sessionId: input.session ?? SESSION,
    challenge: input.challenge,
    iat,
    exp,
  });
  return {
    challenge: input.challenge,
    iat,
    exp,
    signature: sign(null, message, privateKey).toString("base64url"),
  };
}

describe("tenant lock control-plane core against real PostgreSQL", { skip: !DATABASE_URL }, () => {
  let pool: Pool;
  const ceremonyKeys = generateKeyPairSync("ed25519");
  const ceremonyPublicKey = rawPublicKey(ceremonyKeys.publicKey).toString("hex");
  const registrationArgs = {
    publicKey: ceremonyPublicKey,
    keyCheckValue: randomBytes(16).toString("hex"),
    rootKeyVersion: 1,
  };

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

  before(async () => {
    const schema = `tenant_lock_it_${randomUUID().replaceAll("-", "")}`;
    await ensureExomemPostgresTestExtensions(DATABASE_URL!);
    const admin = new Pool({ connectionString: DATABASE_URL });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const scoped = new URL(DATABASE_URL!);
    scoped.searchParams.set("options", `-c search_path=${schema},public`);
    await applyMigrations({ databaseUrl: scoped.toString() });
    await admin.end();
    pool = new Pool({ connectionString: scoped.toString(), max: 4 });
    __setExomemSqlForTests(taggedSql(pool));
    __setExomemTransactionForTests(interactiveTransaction);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE TABLE exomem_users, users CASCADE");
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'lock-owner@example.com')", [
      USER,
    ]);
    await pool.query(
      "INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')",
      [TENANT, USER]
    );
    await pool.query(
      `INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at, auth_methods)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', ARRAY['email_code'])`,
      [SESSION, USER, TENANT, randomBytes(32), randomBytes(32)]
    );
    await pool.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)",
      [CELL, TENANT]
    );
    await pool.query(
      "INSERT INTO exomem_session_email_checks (session_id, code_digest, expires_at, passed_at) VALUES ($1, $2, now() + interval '10 minutes', now())",
      [SESSION, randomBytes(32)]
    );
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool.end();
  });

  async function issue<O extends CeremonyOperation>(
    operation: O,
    args: CeremonyArguments[O],
    cell = CELL
  ) {
    return issueTenantLockChallenge(actor, {
      cellId: cell,
      operation: operation as never,
      arguments: args as never,
    });
  }

  async function registerMaterial(
    privateKey: KeyObject,
    args: CeremonyArguments["registerCeremonyKey"],
    cell = CELL,
    proofInput?: CeremonyProof
  ) {
    const issued = await issue("registerCeremonyKey", args, cell);
    const proof =
      proofInput ??
      proofFor(privateKey, {
        op: "registerCeremonyKey",
        args,
        cell,
        challenge: issued.challenge,
      });
    await registerTenantLockCeremonyKey(actor, {
      cellId: cell,
      publicKey: args.publicKey,
      keyCheckValue: args.keyCheckValue,
      rootKeyVersion: args.rootKeyVersion,
      warningAcknowledged: true,
      proof,
    });
    return issued;
  }

  async function register(cell = CELL, proofInput?: CeremonyProof) {
    return registerMaterial(ceremonyKeys.privateKey, registrationArgs, cell, proofInput);
  }

  function replacementRegistration() {
    const keys = generateKeyPairSync("ed25519");
    return {
      keys,
      args: {
        publicKey: rawPublicKey(keys.publicKey).toString("hex"),
        keyCheckValue: randomBytes(16).toString("hex"),
        rootKeyVersion: 1,
      },
    };
  }

  function ciphertext(): Buffer {
    return Buffer.concat([Buffer.from([1]), randomBytes(60)]);
  }

  function passwordWrapArgs(): CeremonyArguments["enrolLockWrap"] {
    return {
      method: "password",
      wrap: ciphertext().toString("base64url"),
      credentialId: null,
      prfSalt: null,
      password: {
        salt: randomBytes(16).toString("base64url"),
        memoryKiB: 65536,
        iterations: 3,
        parallelism: 4,
        checkPublicKey: randomBytes(32).toString("base64url"),
      },
      codeKey: null,
    };
  }

  async function keyMaterialRow(cell = CELL) {
    const result = await pool.query<{
      public_key: string;
      key_check_value: string;
      ceremony_key_registered_at: Date;
    }>(
      `SELECT lower(encode(ceremony_public_key, 'hex')) AS public_key,
              lower(encode(key_check_value, 'hex')) AS key_check_value,
              ceremony_key_registered_at
       FROM exomem_tenant_lock_keys WHERE cell_id = $1`,
      [cell]
    );
    return result.rows[0]!;
  }

  async function markReady(cell = CELL) {
    const keys = await pool.query(
      "SELECT id, kind FROM exomem_code_keys WHERE tenant_id = $1 AND revoked_at IS NULL",
      [TENANT]
    );
    for (const key of keys.rows as { id: string; kind: string }[]) {
      await pool.query(
        `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, code_key_id, wrap_format_version, root_key_version, ciphertext)
         VALUES ($1, $2, $3, $4, 1, 1, $5)`,
        [
          cell,
          TENANT,
          key.kind === "recovery" ? "recovery_code" : "contact_code",
          key.id,
          ciphertext(),
        ]
      );
    }
    await pool.query(
      `INSERT INTO exomem_tenant_lock_wraps (cell_id, tenant_id, method, wrap_format_version, root_key_version, ciphertext, password_salt, argon2_memory_kib, argon2_iterations, argon2_parallelism, check_public_key)
       VALUES ($1, $2, 'password', 1, 1, $3, $4, 65536, 3, 4, $5)`,
      [cell, TENANT, ciphertext(), randomBytes(16), randomBytes(32)]
    );
    await pool.query(
      "UPDATE exomem_tenant_lock_keys SET saved_code_confirmed_at = now() WHERE cell_id = $1",
      [cell]
    );
  }

  async function addCodeKeys() {
    const recovery = {
      kind: "recovery" as const,
      version: 1,
      publicKey: randomBytes(32).toString("hex"),
    };
    const contact = {
      kind: "contact" as const,
      version: 2,
      publicKey: randomBytes(32).toString("hex"),
    };
    for (const key of [recovery, contact]) {
      await pool.query(
        "INSERT INTO exomem_code_keys (tenant_id, kind, version, public_key) VALUES ($1, $2, $3, $4)",
        [TENANT, key.kind, key.version, Buffer.from(key.publicKey, "hex")]
      );
    }
    return [recovery, contact];
  }

  it("holds one marked read_only cell beside one running cell, refuses a second of either, and moves the mapping only at cutover", async () => {
    const retryAt = new Date(Date.now() + 15 * 60_000);
    const rekey = await pool.connect();
    try {
      await rekey.query("BEGIN");
      await rekey.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'read_only', rekey_prior_state = 'running', rekey_new_cell_id = $2, rekey_retry_at = $3 WHERE cell_id = $1",
        [CELL, NEW_CELL, retryAt]
      );
      await rekey.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)",
        [NEW_CELL, TENANT]
      );
      await rekey.query("COMMIT");
    } catch (error) {
      await rekey.query("ROLLBACK");
      throw error;
    } finally {
      rekey.release();
    }
    assert.equal(
      (await pool.query("SELECT exomem_cloud_active_cell_id($1) AS cell", [TENANT])).rows[0]!.cell,
      CELL
    );
    await assert.rejects(
      pool.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('cccccccccccccccc', $1, 'running')",
        [TENANT]
      ),
      { code: "23505" }
    );
    await assert.rejects(
      pool.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, rekey_prior_state, rekey_new_cell_id, rekey_retry_at) VALUES ('dddddddddddddddd', $1, 'read_only', 'running', $2, $3)",
        [TENANT, NEW_CELL, retryAt]
      ),
      { code: "23505" }
    );
    const otherUser = randomUUID();
    const otherTenant = randomUUID();
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'pair-other@example.com')", [
      otherUser,
    ]);
    await pool.query(
      "INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')",
      [otherTenant, otherUser]
    );
    await pool.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('cccccccccccccccc', $1, 'running')",
      [otherTenant]
    );
    const otherRekey = await pool.connect();
    try {
      await otherRekey.query("BEGIN");
      await otherRekey.query(
        "UPDATE exomem_cloud_cells SET desired_state = 'read_only', rekey_prior_state = 'running', rekey_new_cell_id = 'dddddddddddddddd', rekey_retry_at = $1 WHERE cell_id = 'cccccccccccccccc'",
        [retryAt]
      );
      await otherRekey.query(
        "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('dddddddddddddddd', $1, 'running')",
        [otherTenant]
      );
      await otherRekey.query("COMMIT");
    } catch (error) {
      await otherRekey.query("ROLLBACK");
      throw error;
    } finally {
      otherRekey.release();
    }
    assert.equal(
      (await pool.query("SELECT exomem_cloud_active_cell_id($1) AS cell", [otherTenant])).rows[0]!
        .cell,
      "cccccccccccccccc"
    );

    await pool.query("UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1", [
      CELL,
    ]);
    assert.equal(
      (await pool.query("SELECT exomem_cloud_active_cell_id($1) AS cell", [TENANT])).rows[0]!.cell,
      NEW_CELL
    );
  });

  it("registers a ceremony key once, refuses a replay and records no key for a wrong-cell signature", async () => {
    const issued = await register();
    assert.equal(issued.sessionId, SESSION);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_keys WHERE cell_id = $1",
          [CELL]
        )
      ).rows[0]!.n,
      1
    );
    const replay = proofFor(ceremonyKeys.privateKey, {
      op: "registerCeremonyKey",
      args: registrationArgs,
      challenge: issued.challenge,
    });
    await assert.rejects(
      registerTenantLockCeremonyKey(actor, {
        cellId: CELL,
        publicKey: ceremonyPublicKey,
        keyCheckValue: registrationArgs.keyCheckValue,
        rootKeyVersion: 1,
        warningAcknowledged: true,
        proof: replay,
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );

    const secondKeys = generateKeyPairSync("ed25519");
    const secondPublic = rawPublicKey(secondKeys.publicKey).toString("hex");
    const secondArgs = {
      publicKey: secondPublic,
      keyCheckValue: randomBytes(16).toString("hex"),
      rootKeyVersion: 1,
    };
    const wrongIssued = await issue("registerCeremonyKey", secondArgs);
    await pool.query("DELETE FROM exomem_tenant_lock_keys WHERE cell_id = $1", [CELL]);
    const wrongCellProof = proofFor(secondKeys.privateKey, {
      op: "registerCeremonyKey",
      args: secondArgs,
      cell: NEW_CELL,
      challenge: wrongIssued.challenge,
    });
    await assert.rejects(
      registerTenantLockCeremonyKey(actor, {
        cellId: CELL,
        publicKey: secondPublic,
        keyCheckValue: registrationArgs.keyCheckValue,
        rootKeyVersion: 1,
        warningAcknowledged: true,
        proof: wrongCellProof,
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n,
      0
    );
  });

  it("re-registers an abandoned ceremony key and the old key no longer verifies a proof", async () => {
    await register();
    await pool.query(
      "UPDATE exomem_tenant_lock_keys SET ceremony_key_registered_at = '2000-01-01T00:00:00Z' WHERE cell_id = $1",
      [CELL]
    );
    const replacement = replacementRegistration();
    await registerMaterial(replacement.keys.privateKey, replacement.args);

    const row = await keyMaterialRow();
    assert.equal(row.public_key, replacement.args.publicKey);
    assert.equal(row.key_check_value, replacement.args.keyCheckValue);
    assert.equal(row.ceremony_key_registered_at > new Date("2001-01-01T00:00:00Z"), true);

    const wrapArgs = passwordWrapArgs();
    const oldIssued = await issue("enrolLockWrap", wrapArgs);
    await assert.rejects(
      enrolLockWrap(actor, {
        cellId: CELL,
        arguments: wrapArgs,
        proof: proofFor(ceremonyKeys.privateKey, {
          op: "enrolLockWrap",
          args: wrapArgs,
          challenge: oldIssued.challenge,
        }),
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    const replacementIssued = await issue("enrolLockWrap", wrapArgs);
    const enrolled = await enrolLockWrap(actor, {
      cellId: CELL,
      arguments: wrapArgs,
      proof: proofFor(replacement.keys.privateKey, {
        op: "enrolLockWrap",
        args: wrapArgs,
        challenge: replacementIssued.challenge,
      }),
    });
    assert.equal(typeof enrolled.wrapId, "string");
  });

  it("re-registers an interrupted setup by dropping its wraps and leaving the live recovery key untouched", async () => {
    const liveKeys = generateKeyPairSync("ed25519");
    const liveRecovery = {
      kind: "recovery" as const,
      version: 1,
      publicKey: rawPublicKey(liveKeys.publicKey).toString("hex"),
    };
    const inserted = await pool.query(
      "INSERT INTO exomem_code_keys (tenant_id, kind, version, public_key) VALUES ($1, 'recovery', 1, $2) RETURNING id",
      [TENANT, Buffer.from(liveRecovery.publicKey, "hex")]
    );
    const liveCodeKeyId = inserted.rows[0]!.id as string;

    await register();
    const wrapArgs: CeremonyArguments["enrolLockWrap"] = {
      method: "recovery_code",
      wrap: ciphertext().toString("base64url"),
      credentialId: null,
      prfSalt: null,
      password: null,
      codeKey: { kind: "recovery", version: 2, publicKey: randomBytes(32).toString("hex") },
    };
    const wrapIssued = await issue("enrolLockWrap", wrapArgs);
    await enrolLockWrap(actor, {
      cellId: CELL,
      arguments: wrapArgs,
      proof: proofFor(ceremonyKeys.privateKey, {
        op: "enrolLockWrap",
        args: wrapArgs,
        challenge: wrapIssued.challenge,
      }),
      savedCodeConfirmed: true,
    });
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE cell_id = $1",
          [CELL]
        )
      ).rows[0]!.n,
      1
    );

    const replacement = replacementRegistration();
    await registerMaterial(replacement.keys.privateKey, replacement.args);
    const after = await keyMaterialRow();
    assert.equal(after.public_key, replacement.args.publicKey);
    assert.equal(after.key_check_value, replacement.args.keyCheckValue);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM exomem_tenant_lock_wraps WHERE cell_id = $1",
          [CELL]
        )
      ).rows[0]!.n,
      0
    );
    const keyRows = await pool.query(
      "SELECT version, revoked_at FROM exomem_code_keys WHERE tenant_id = $1 AND kind = 'recovery' ORDER BY version",
      [TENANT]
    );
    assert.equal(keyRows.rows.length, 1);
    assert.equal(keyRows.rows[0]!.version, 1);
    assert.equal(keyRows.rows[0]!.revoked_at, null);
    const lockRow = await pool.query(
      "SELECT saved_code_confirmed_at, warning_acknowledged_at, root_key_version FROM exomem_tenant_lock_keys WHERE cell_id = $1",
      [CELL]
    );
    assert.equal(lockRow.rows[0]!.saved_code_confirmed_at, null);
    assert.notEqual(lockRow.rows[0]!.warning_acknowledged_at, null);
    assert.equal(lockRow.rows[0]!.root_key_version, 1);

    const challenge = randomBytes(32);
    const signature = sign(
      null,
      Buffer.from(codeChallengeMessage(TENANT, liveRecovery.version, challenge)),
      liveKeys.privateKey
    );
    const verified = await verifyCodeKeySignatures(taggedSql(pool), {
      tenantId: TENANT,
      challenge,
      signatures: [{ codeKeyId: liveCodeKeyId, signature }],
    });
    assert.equal(verified?.id, liveCodeKeyId);
  });

  it("refuses ceremony-key re-registration once the lock is enabled", async () => {
    await register();
    await pool.query(
      "UPDATE exomem_tenant_lock_keys SET first_tenant_locked_statement_at = now(), mode_statement_generation = 1 WHERE cell_id = $1",
      [CELL]
    );
    const before = await keyMaterialRow();
    const replacement = replacementRegistration();
    await assert.rejects(registerMaterial(replacement.keys.privateKey, replacement.args), {
      code: "CODE_KEY_CHANGE_REFUSED",
    });
    const after = await keyMaterialRow();
    assert.equal(after.public_key, before.public_key);
    assert.equal(after.key_check_value, before.key_check_value);
  });

  it("leaves another tenant's cell untouched by ceremony-key re-registration", async () => {
    await register();
    const otherUser = randomUUID();
    const otherTenant = randomUUID();
    const otherCell = "cccccccccccccccc";
    const otherPublicKey = randomBytes(32).toString("hex");
    const otherKeyCheckValue = randomBytes(16).toString("hex");
    await pool.query(
      "INSERT INTO exomem_users (id, email) VALUES ($1, 'other-lock-cell@example.com')",
      [otherUser]
    );
    await pool.query(
      "INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')",
      [otherTenant, otherUser]
    );
    await pool.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)",
      [otherCell, otherTenant]
    );
    await pool.query(
      `INSERT INTO exomem_tenant_lock_keys (cell_id, tenant_id, ceremony_public_key, ceremony_key_registered_at, key_check_value, root_key_version, warning_acknowledged_at)
       VALUES ($1, $2, $3, now(), $4, 1, now())`,
      [
        otherCell,
        otherTenant,
        Buffer.from(otherPublicKey, "hex"),
        Buffer.from(otherKeyCheckValue, "hex"),
      ]
    );

    const replacement = replacementRegistration();
    await registerMaterial(replacement.keys.privateKey, replacement.args);
    const other = await keyMaterialRow(otherCell);
    assert.equal(other.public_key, otherPublicKey);
    assert.equal(other.key_check_value, otherKeyCheckValue);
  });

  it("refuses a signature made for another operation and consumes its challenge", async () => {
    const issued = await issueTenantLockChallenge(actor, {
      cellId: CELL,
      operation: "registerCeremonyKey",
      arguments: registrationArgs,
    });
    const foreignArgs = {
      recipient: RECIPIENT,
      codeKeys: [
        { kind: "recovery" as const, version: 1, publicKey: randomBytes(32).toString("hex") },
      ],
    };
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "firstTenantLockedStatement",
      args: foreignArgs,
      challenge: issued.challenge,
    });
    await assert.rejects(
      registerTenantLockCeremonyKey(actor, {
        cellId: CELL,
        publicKey: ceremonyPublicKey,
        keyCheckValue: registrationArgs.keyCheckValue,
        rootKeyVersion: 1,
        warningAcknowledged: true,
        proof,
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    assert.notEqual(
      (await pool.query("SELECT consumed_at FROM exomem_tenant_lock_challenges")).rows[0]!
        .consumed_at,
      null
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n,
      0
    );
  });

  it("refuses a proof whose arguments do not match the issued challenge before any key write", async () => {
    const issued = await issueTenantLockChallenge(actor, {
      cellId: CELL,
      operation: "registerCeremonyKey",
      arguments: registrationArgs,
    });
    const altered = {
      publicKey: randomBytes(32).toString("hex"),
      keyCheckValue: randomBytes(16).toString("hex"),
      rootKeyVersion: 1,
    };
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "registerCeremonyKey",
      args: altered,
      challenge: issued.challenge,
    });
    await assert.rejects(
      registerTenantLockCeremonyKey(actor, {
        cellId: CELL,
        publicKey: altered.publicKey,
        keyCheckValue: registrationArgs.keyCheckValue,
        rootKeyVersion: 1,
        warningAcknowledged: true,
        proof,
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    assert.equal(
      (await pool.query("SELECT consumed_at FROM exomem_tenant_lock_challenges")).rows[0]!
        .consumed_at,
      null
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n,
      0
    );
  });

  it("accepts one of two requests that carry the same proof at the same time", async () => {
    const issued = await issueTenantLockChallenge(actor, {
      cellId: CELL,
      operation: "registerCeremonyKey",
      arguments: registrationArgs,
    });
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "registerCeremonyKey",
      args: registrationArgs,
      challenge: issued.challenge,
    });
    const register = () =>
      registerTenantLockCeremonyKey(actor, {
        cellId: CELL,
        publicKey: ceremonyPublicKey,
        keyCheckValue: registrationArgs.keyCheckValue,
        rootKeyVersion: 1,
        warningAcknowledged: true,
        proof,
      });
    const results = await Promise.allSettled([register(), register()]);
    const refused = results.filter((result) => result.status === "rejected");
    assert.equal(refused.length, 1);
    assert.equal((refused[0]!.reason as { code: string }).code, "CEREMONY_PROOF_REFUSED");
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n,
      1
    );
  });

  it("refuses an expired challenge even when the signature is valid", async () => {
    const issued = await issueTenantLockChallenge(actor, {
      cellId: CELL,
      operation: "registerCeremonyKey",
      arguments: registrationArgs,
    });
    await pool.query(
      "UPDATE exomem_tenant_lock_challenges SET expires_at = now() - interval '1 second'"
    );
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "registerCeremonyKey",
      args: registrationArgs,
      challenge: issued.challenge,
    });
    await assert.rejects(
      registerTenantLockCeremonyKey(actor, {
        cellId: CELL,
        publicKey: ceremonyPublicKey,
        keyCheckValue: registrationArgs.keyCheckValue,
        rootKeyVersion: 1,
        warningAcknowledged: true,
        proof,
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
  });

  it("keeps another tenant from using a challenge, and binds the session that issued it", async () => {
    const otherUser = randomUUID();
    const otherTenant = randomUUID();
    const otherSession = randomUUID();
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'other@example.com')", [
      otherUser,
    ]);
    await pool.query(
      "INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')",
      [otherTenant, otherUser]
    );
    await pool.query(
      "INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')",
      [otherSession, otherUser, otherTenant, randomBytes(32), randomBytes(32)]
    );
    const issued = await issueTenantLockChallenge(actor, {
      cellId: CELL,
      operation: "registerCeremonyKey",
      arguments: registrationArgs,
    });
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "registerCeremonyKey",
      args: registrationArgs,
      challenge: issued.challenge,
    });
    await assert.rejects(
      registerTenantLockCeremonyKey(
        {
          kind: "owner",
          sessionId: otherSession,
          tenantId: otherTenant,
          userId: otherUser,
          reviewer: false,
        },
        {
          cellId: CELL,
          publicKey: ceremonyPublicKey,
          keyCheckValue: registrationArgs.keyCheckValue,
          rootKeyVersion: 1,
          warningAcknowledged: true,
          proof,
        }
      ),
      { code: "NOT_FOUND" }
    );
    const sameTenantOtherSession = randomUUID();
    await pool.query(
      "INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')",
      [sameTenantOtherSession, USER, TENANT, randomBytes(32), randomBytes(32)]
    );
    await assert.rejects(
      registerTenantLockCeremonyKey(
        {
          kind: "owner",
          sessionId: sameTenantOtherSession,
          tenantId: TENANT,
          userId: USER,
          reviewer: false,
        },
        {
          cellId: CELL,
          publicKey: ceremonyPublicKey,
          keyCheckValue: registrationArgs.keyCheckValue,
          rootKeyVersion: 1,
          warningAcknowledged: true,
          proof,
        }
      ),
      { code: "CEREMONY_PROOF_REFUSED" }
    );

    const otherCell = "cccccccccccccccc";
    await pool.query(
      "INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)",
      [otherCell, otherTenant]
    );
    const foreignProof = proofFor(ceremonyKeys.privateKey, {
      op: "registerCeremonyKey",
      args: registrationArgs,
      cell: otherCell,
      session: otherSession,
      challenge: issued.challenge,
    });
    await assert.rejects(
      registerTenantLockCeremonyKey(
        {
          kind: "owner",
          sessionId: otherSession,
          tenantId: otherTenant,
          userId: otherUser,
          reviewer: false,
        },
        {
          cellId: otherCell,
          publicKey: ceremonyPublicKey,
          keyCheckValue: registrationArgs.keyCheckValue,
          rootKeyVersion: 1,
          warningAcknowledged: true,
          proof: foreignProof,
        }
      ),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    assert.equal(
      (await pool.query("SELECT consumed_at FROM exomem_tenant_lock_challenges")).rows[0]!
        .consumed_at,
      null
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n,
      0
    );
  });

  it("refuses the first tenant-locked statement before ceremony-key registration", async () => {
    const codeKeys = await addCodeKeys();
    const args = { recipient: RECIPIENT, codeKeys };
    const issued = await issue("firstTenantLockedStatement", args);
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "firstTenantLockedStatement",
      args,
      challenge: issued.challenge,
    });
    await assert.rejects(
      signFirstTenantLockedStatement(actor, {
        cellId: CELL,
        recipient: RECIPIENT,
        codeKeys,
        proof,
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n,
      0
    );
  });

  it("signs generation 1 only after the ceremony key and every active code key are registered", async () => {
    const codeKeys = await addCodeKeys();
    await register();
    await markReady();
    const args = { recipient: RECIPIENT, codeKeys };
    const issued = await issue("firstTenantLockedStatement", args);
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "firstTenantLockedStatement",
      args,
      challenge: issued.challenge,
    });
    const result = await signFirstTenantLockedStatement(actor, {
      cellId: CELL,
      recipient: RECIPIENT,
      codeKeys,
      proof,
    });
    assert.equal(result.generation, 1);
    const verified = await jwtVerify(result.statement, grantKeys.publicKey, {
      audience: "exomem-cell-mode",
    });
    assert.equal(verified.payload.mode, "tenant_locked");
    assert.equal(verified.payload.recipient, RECIPIENT);
    assert.equal(verified.payload.cell_id, CELL);
    assert.equal(verified.payload.tenant_id, TENANT);
    assert.equal(verified.payload.generation, 1);
    assert.equal(
      (
        await pool.query(
          "SELECT first_tenant_locked_statement_at IS NOT NULL AS done FROM exomem_tenant_lock_keys WHERE cell_id = $1",
          [CELL]
        )
      ).rows[0]!.done,
      true
    );
    assert.equal(await keysSideRecords.lockOn(taggedSql(pool), TENANT), true);
    const ownerSession = { id: SESSION, tenantId: TENANT, userId: USER };
    const extraKey = {
      kind: "contact" as const,
      version: 3,
      publicKey: randomBytes(32).toString("hex"),
    };
    await assert.rejects(keysSide.addCodeKey(ownerSession, extraKey, null), {
      code: "CODE_KEY_CHANGE_REFUSED",
    });
    await assert.rejects(keysSide.revokeCodeKey(ownerSession, randomUUID(), null), {
      code: "CODE_KEY_CHANGE_REFUSED",
    });
    await assert.rejects(keysSide.replaceCodeKeys(ownerSession, [extraKey], null), {
      code: "CODE_KEY_CHANGE_REFUSED",
    });
  });

  it("waits for a reset finish's tenant lock before consuming or signing the first statement", async () => {
    const codeKeys = await addCodeKeys();
    await register();
    await markReady();
    const args = { recipient: RECIPIENT, codeKeys };
    const issued = await issue("firstTenantLockedStatement", args);
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "firstTenantLockedStatement",
      args,
      challenge: issued.challenge,
    });
    const resetLike = await pool.connect();
    try {
      await resetLike.query("BEGIN");
      await resetLike.query("SELECT id FROM exomem_tenants WHERE id = $1 FOR UPDATE", [TENANT]);
      const signing = signFirstTenantLockedStatement(actor, {
        cellId: CELL,
        recipient: RECIPIENT,
        codeKeys,
        proof,
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(
        Number(
          (
            await pool.query(
              "SELECT mode_statement_generation FROM exomem_tenant_lock_keys WHERE cell_id = $1",
              [CELL]
            )
          ).rows[0]!.mode_statement_generation
        ),
        0
      );
      assert.equal(
        (
          await pool.query(
            "SELECT consumed_at FROM exomem_tenant_lock_challenges WHERE operation = 'firstTenantLockedStatement'"
          )
        ).rows[0]!.consumed_at,
        null
      );
      await resetLike.query("COMMIT");
      assert.equal((await signing).generation, 1);
    } finally {
      resetLike.release();
    }
  });

  it("refuses the statement when the named code keys are not exactly the registered active keys", async () => {
    const codeKeys = await addCodeKeys();
    await register();
    const wrong = [{ ...codeKeys[0]!, publicKey: randomBytes(32).toString("hex") }, codeKeys[1]!];
    const args = { recipient: RECIPIENT, codeKeys: wrong };
    const issued = await issue("firstTenantLockedStatement", args);
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "firstTenantLockedStatement",
      args,
      challenge: issued.challenge,
    });
    await assert.rejects(
      signFirstTenantLockedStatement(actor, {
        cellId: CELL,
        recipient: RECIPIENT,
        codeKeys: wrong,
        proof,
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
  });

  it("spends no app-code miss on an enable that a bad proof or an enabled lock refuses", async () => {
    const codeKeys = await addCodeKeys();
    await register();
    await markReady();
    const authenticatorId = randomUUID();
    const envelope = sealTotpSecret(mintTotpSecret(), { tenantId: TENANT, authenticatorId });
    await pool.query(
      "INSERT INTO exomem_totp_authenticators (id, tenant_id, secret_envelope, confirmed_at) VALUES ($1, $2, $3, now())",
      [authenticatorId, TENANT, JSON.stringify(envelope)]
    );
    const args = { recipient: RECIPIENT, codeKeys };
    const misses = async () =>
      (
        await pool.query(
          "SELECT consecutive_misses FROM exomem_totp_authenticators WHERE tenant_id = $1",
          [TENANT]
        )
      ).rows[0]!.consecutive_misses;

    const wrongKey = generateKeyPairSync("ed25519").privateKey;
    const forged = await issue("firstTenantLockedStatement", args);
    await assert.rejects(
      signFirstTenantLockedStatement(actor, {
        cellId: CELL,
        recipient: RECIPIENT,
        codeKeys,
        proof: proofFor(wrongKey, {
          op: "firstTenantLockedStatement",
          args,
          challenge: forged.challenge,
        }),
        totpCode: "000000",
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    assert.equal(await misses(), 0);

    await pool.query(
      "UPDATE exomem_tenant_lock_keys SET first_tenant_locked_statement_at = now(), mode_statement_generation = 1 WHERE cell_id = $1",
      [CELL]
    );
    const again = await issue("firstTenantLockedStatement", args);
    await assert.rejects(
      signFirstTenantLockedStatement(actor, {
        cellId: CELL,
        recipient: RECIPIENT,
        codeKeys,
        proof: proofFor(ceremonyKeys.privateKey, {
          op: "firstTenantLockedStatement",
          args,
          challenge: again.challenge,
        }),
        totpCode: "000000",
      }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    assert.equal(await misses(), 0);
  });

  it("refuses enable without a fresh email check or without confirmed working wraps", async () => {
    const codeKeys = await addCodeKeys();
    await register();
    const args = { recipient: RECIPIENT, codeKeys };
    const issued = await issue("firstTenantLockedStatement", args);
    const proof = proofFor(ceremonyKeys.privateKey, {
      op: "firstTenantLockedStatement",
      args,
      challenge: issued.challenge,
    });
    await assert.rejects(
      signFirstTenantLockedStatement(actor, {
        cellId: CELL,
        recipient: RECIPIENT,
        codeKeys,
        proof,
      }),
      { code: "TENANT_LOCK_NOT_READY" }
    );

    await markReady();
    await pool.query(
      "UPDATE exomem_session_email_checks SET used_at = now() WHERE session_id = $1",
      [SESSION]
    );
    const second = await issue("firstTenantLockedStatement", args);
    const secondProof = proofFor(ceremonyKeys.privateKey, {
      op: "firstTenantLockedStatement",
      args,
      challenge: second.challenge,
    });
    await assert.rejects(
      signFirstTenantLockedStatement(actor, {
        cellId: CELL,
        recipient: RECIPIENT,
        codeKeys,
        proof: secondProof,
      }),
      { code: "EMAIL_CHECK_REQUIRED" }
    );
  });
});
