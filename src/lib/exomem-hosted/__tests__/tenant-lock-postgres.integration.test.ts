import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { jwtVerify } from "jose";
import { Pool, type PoolClient } from "pg";
import { applyMigrations } from "../../../../scripts/migrate";
import { ceremonyArgumentHash, ceremonyProofMessage, keysSideRecords, type CeremonyArguments, type CeremonyOperation, type CeremonyProof } from "../ceremony-proof";
import { __setExomemSqlForTests, __setExomemTransactionForTests, type ExomemSql } from "../db";
import { issueTenantLockChallenge, registerTenantLockCeremonyKey, signFirstTenantLockedStatement } from "../tenant-lock";
import { ensureExomemPostgresTestExtensions } from "./postgres-test-extensions";

// Migration 0117's mapping, indexes, registration proof and first-statement gate against real
// PostgreSQL. The proof bytes are the ones ceremony-proof.ts pins; no route or UI is involved.

process.env.EXOMEM_CONTROL_PLANE_KEY = Buffer.alloc(32, 11).toString("base64url");
process.env.EXOMEM_TENANT_LOCK = "true";
const grantKeys = generateKeyPairSync("ed25519");
process.env.EXOMEM_CLOUD_GRANT_SIGNING_KEY = grantKeys.privateKey.export({ format: "pem", type: "pkcs8" }).toString();

const DATABASE_URL = process.env.EXOMEM_TEST_DATABASE_URL;
const USER = "33333333-3333-4333-8333-333333333333";
const TENANT = "44444444-4444-4444-8444-444444444444";
const SESSION = "55555555-5555-4555-8555-555555555555";
const CELL = "aaaaaaaaaaaaaaaa";
const NEW_CELL = "bbbbbbbbbbbbbbbb";
const RECIPIENT = "age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2z";
const actor = { kind: "owner" as const, sessionId: SESSION, tenantId: TENANT };

function taggedSql(client: Pool | PoolClient): ExomemSql {
  return async (strings, ...values) => {
    const text = strings.reduce((query, part, index) => query + part + (index < values.length ? `$${index + 1}` : ""), "");
    const result = await client.query(text, values);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  };
}

function rawPublicKey(key: KeyObject): Buffer {
  return Buffer.from(key.export({ format: "der", type: "spki" })).subarray(-32);
}

function proofFor<O extends CeremonyOperation>(
  privateKey: KeyObject,
  input: { op: O; args: CeremonyArguments[O]; cell?: string; session?: string; challenge: string; iat?: number; exp?: number }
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
  return { challenge: input.challenge, iat, exp, signature: sign(null, message, privateKey).toString("base64url") };
}

describe("tenant lock control-plane core against real PostgreSQL", { skip: !DATABASE_URL }, () => {
  let pool: Pool;
  const ceremonyKeys = generateKeyPairSync("ed25519");
  const ceremonyPublicKey = rawPublicKey(ceremonyKeys.publicKey).toString("hex");
  const registrationArgs = { publicKey: ceremonyPublicKey };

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
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'lock-owner@example.com')", [USER]);
    await pool.query("INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')", [TENANT, USER]);
    await pool.query(
      `INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at, auth_methods)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', ARRAY['email_code'])`,
      [SESSION, USER, TENANT, randomBytes(32), randomBytes(32)]
    );
    await pool.query("INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)", [CELL, TENANT]);
  });

  after(async () => {
    __setExomemSqlForTests(null);
    __setExomemTransactionForTests(null);
    await pool.end();
  });

  async function issue<O extends CeremonyOperation>(operation: O, args: CeremonyArguments[O], cell = CELL) {
    return issueTenantLockChallenge(actor, { cellId: cell, operation: operation as never, arguments: args as never });
  }

  async function register(cell = CELL, proofInput?: CeremonyProof) {
    const issued = await issue("registerCeremonyKey", registrationArgs, cell);
    const proof = proofInput ?? proofFor(ceremonyKeys.privateKey, { op: "registerCeremonyKey", args: registrationArgs, cell, challenge: issued.challenge });
    await registerTenantLockCeremonyKey(actor, { cellId: cell, publicKey: ceremonyPublicKey, proof });
    return issued;
  }

  async function addCodeKeys() {
    const recovery = { kind: "recovery" as const, version: 1, publicKey: randomBytes(32).toString("hex") };
    const contact = { kind: "contact" as const, version: 2, publicKey: randomBytes(32).toString("hex") };
    for (const key of [recovery, contact]) {
      await pool.query("INSERT INTO exomem_code_keys (tenant_id, kind, version, public_key) VALUES ($1, $2, $3, $4)", [TENANT, key.kind, key.version, Buffer.from(key.publicKey, "hex")]);
    }
    return [recovery, contact];
  }

  it("holds one marked read_only cell beside one running cell, refuses a second of either, and moves the mapping only at cutover", async () => {
    const retryAt = new Date(Date.now() + 15 * 60_000);
    const rekey = await pool.connect();
    try {
      await rekey.query("BEGIN");
      await rekey.query("UPDATE exomem_cloud_cells SET desired_state = 'read_only', rekey_prior_state = 'running', rekey_new_cell_id = $2, rekey_retry_at = $3 WHERE cell_id = $1", [CELL, NEW_CELL, retryAt]);
      await rekey.query("INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)", [NEW_CELL, TENANT]);
      await rekey.query("COMMIT");
    } catch (error) {
      await rekey.query("ROLLBACK");
      throw error;
    } finally {
      rekey.release();
    }
    assert.equal((await pool.query("SELECT exomem_cloud_active_cell_id($1) AS cell", [TENANT])).rows[0]!.cell, CELL);
    await assert.rejects(
      pool.query("INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('cccccccccccccccc', $1, 'running')", [TENANT]),
      { code: "23505" }
    );
    await assert.rejects(
      pool.query("INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, rekey_prior_state, rekey_new_cell_id, rekey_retry_at) VALUES ('dddddddddddddddd', $1, 'read_only', 'running', $2, $3)", [TENANT, NEW_CELL, retryAt]),
      { code: "23505" }
    );
    const otherUser = randomUUID();
    const otherTenant = randomUUID();
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'pair-other@example.com')", [otherUser]);
    await pool.query("INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')", [otherTenant, otherUser]);
    await pool.query("INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('cccccccccccccccc', $1, 'running')", [otherTenant]);
    const otherRekey = await pool.connect();
    try {
      await otherRekey.query("BEGIN");
      await otherRekey.query("UPDATE exomem_cloud_cells SET desired_state = 'read_only', rekey_prior_state = 'running', rekey_new_cell_id = 'dddddddddddddddd', rekey_retry_at = $1 WHERE cell_id = 'cccccccccccccccc'", [retryAt]);
      await otherRekey.query("INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state) VALUES ('dddddddddddddddd', $1, 'running')", [otherTenant]);
      await otherRekey.query("COMMIT");
    } catch (error) {
      await otherRekey.query("ROLLBACK");
      throw error;
    } finally {
      otherRekey.release();
    }
    assert.equal((await pool.query("SELECT exomem_cloud_active_cell_id($1) AS cell", [otherTenant])).rows[0]!.cell, "cccccccccccccccc");

    await pool.query("UPDATE exomem_cloud_cells SET desired_state = 'deleted' WHERE cell_id = $1", [CELL]);
    assert.equal((await pool.query("SELECT exomem_cloud_active_cell_id($1) AS cell", [TENANT])).rows[0]!.cell, NEW_CELL);
  });

  it("registers a ceremony key once, refuses a replay and records no key for a wrong-cell signature", async () => {
    const issued = await register();
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys WHERE cell_id = $1", [CELL])).rows[0]!.n, 1);
    const replay = proofFor(ceremonyKeys.privateKey, { op: "registerCeremonyKey", args: registrationArgs, challenge: issued.challenge });
    await assert.rejects(registerTenantLockCeremonyKey(actor, { cellId: CELL, publicKey: ceremonyPublicKey, proof: replay }), { code: "CEREMONY_PROOF_REFUSED" });

    const secondKeys = generateKeyPairSync("ed25519");
    const secondPublic = rawPublicKey(secondKeys.publicKey).toString("hex");
    const secondArgs = { publicKey: secondPublic };
    const wrongIssued = await issue("registerCeremonyKey", secondArgs);
    await pool.query("UPDATE exomem_tenant_lock_keys SET first_tenant_locked_statement_at = NULL, mode_statement_generation = 0, ceremony_public_key = NULL, ceremony_key_registered_at = NULL WHERE cell_id = $1", [CELL]);
    await pool.query("DELETE FROM exomem_tenant_lock_keys WHERE cell_id = $1", [CELL]);
    const wrongCellProof = proofFor(secondKeys.privateKey, { op: "registerCeremonyKey", args: secondArgs, cell: NEW_CELL, challenge: wrongIssued.challenge });
    await assert.rejects(registerTenantLockCeremonyKey(actor, { cellId: CELL, publicKey: secondPublic, proof: wrongCellProof }), { code: "CEREMONY_PROOF_REFUSED" });
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n, 0);
  });

  it("refuses a signature made for another operation and consumes its challenge", async () => {
    const issued = await issueTenantLockChallenge(actor, { cellId: CELL, operation: "registerCeremonyKey", arguments: registrationArgs });
    const foreignArgs = {
      recipient: RECIPIENT,
      codeKeys: [{ kind: "recovery" as const, version: 1, publicKey: randomBytes(32).toString("hex") }],
    };
    const proof = proofFor(ceremonyKeys.privateKey, { op: "firstTenantLockedStatement", args: foreignArgs, challenge: issued.challenge });
    await assert.rejects(registerTenantLockCeremonyKey(actor, { cellId: CELL, publicKey: ceremonyPublicKey, proof }), { code: "CEREMONY_PROOF_REFUSED" });
    assert.notEqual((await pool.query("SELECT consumed_at FROM exomem_tenant_lock_challenges")).rows[0]!.consumed_at, null);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n, 0);
  });

  it("refuses a proof whose arguments do not match the issued challenge before any key write", async () => {
    const issued = await issueTenantLockChallenge(actor, { cellId: CELL, operation: "registerCeremonyKey", arguments: registrationArgs });
    const altered = { publicKey: randomBytes(32).toString("hex") };
    const proof = proofFor(ceremonyKeys.privateKey, { op: "registerCeremonyKey", args: altered, challenge: issued.challenge });
    await assert.rejects(registerTenantLockCeremonyKey(actor, { cellId: CELL, publicKey: altered.publicKey, proof }), { code: "CEREMONY_PROOF_REFUSED" });
    assert.equal((await pool.query("SELECT consumed_at FROM exomem_tenant_lock_challenges")).rows[0]!.consumed_at, null);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n, 0);
  });

  it("refuses an expired challenge even when the signature is valid", async () => {
    const issued = await issueTenantLockChallenge(actor, { cellId: CELL, operation: "registerCeremonyKey", arguments: registrationArgs });
    await pool.query("UPDATE exomem_tenant_lock_challenges SET expires_at = now() - interval '1 second'");
    const proof = proofFor(ceremonyKeys.privateKey, { op: "registerCeremonyKey", args: registrationArgs, challenge: issued.challenge });
    await assert.rejects(registerTenantLockCeremonyKey(actor, { cellId: CELL, publicKey: ceremonyPublicKey, proof }), { code: "CEREMONY_PROOF_REFUSED" });
  });

  it("keeps another tenant from using a challenge, and binds the session that issued it", async () => {
    const otherUser = randomUUID();
    const otherTenant = randomUUID();
    const otherSession = randomUUID();
    await pool.query("INSERT INTO exomem_users (id, email) VALUES ($1, 'other@example.com')", [otherUser]);
    await pool.query("INSERT INTO exomem_tenants (id, owner_user_id, status, desired_state) VALUES ($1, $2, 'active', 'running')", [otherTenant, otherUser]);
    await pool.query("INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')", [otherSession, otherUser, otherTenant, randomBytes(32), randomBytes(32)]);
    const issued = await issueTenantLockChallenge(actor, { cellId: CELL, operation: "registerCeremonyKey", arguments: registrationArgs });
    const proof = proofFor(ceremonyKeys.privateKey, { op: "registerCeremonyKey", args: registrationArgs, challenge: issued.challenge });
    await assert.rejects(
      registerTenantLockCeremonyKey({ kind: "owner", sessionId: otherSession, tenantId: otherTenant }, { cellId: CELL, publicKey: ceremonyPublicKey, proof }),
      { code: "NOT_FOUND" }
    );
    const sameTenantOtherSession = randomUUID();
    await pool.query("INSERT INTO exomem_sessions (id, user_id, tenant_id, session_digest, csrf_digest, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')", [sameTenantOtherSession, USER, TENANT, randomBytes(32), randomBytes(32)]);
    await assert.rejects(
      registerTenantLockCeremonyKey({ kind: "owner", sessionId: sameTenantOtherSession, tenantId: TENANT }, { cellId: CELL, publicKey: ceremonyPublicKey, proof }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );

    const otherCell = "cccccccccccccccc";
    await pool.query("INSERT INTO exomem_cloud_cells (cell_id, tenant_id, desired_state, ready) VALUES ($1, $2, 'running', true)", [otherCell, otherTenant]);
    const foreignProof = proofFor(ceremonyKeys.privateKey, {
      op: "registerCeremonyKey",
      args: registrationArgs,
      cell: otherCell,
      session: otherSession,
      challenge: issued.challenge,
    });
    await assert.rejects(
      registerTenantLockCeremonyKey({ kind: "owner", sessionId: otherSession, tenantId: otherTenant }, { cellId: otherCell, publicKey: ceremonyPublicKey, proof: foreignProof }),
      { code: "CEREMONY_PROOF_REFUSED" }
    );
    assert.equal((await pool.query("SELECT consumed_at FROM exomem_tenant_lock_challenges")).rows[0]!.consumed_at, null);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n, 0);
  });

  it("refuses the first tenant-locked statement before ceremony-key registration", async () => {
    const codeKeys = await addCodeKeys();
    const args = { recipient: RECIPIENT, codeKeys };
    const issued = await issue("firstTenantLockedStatement", args);
    const proof = proofFor(ceremonyKeys.privateKey, { op: "firstTenantLockedStatement", args, challenge: issued.challenge });
    await assert.rejects(signFirstTenantLockedStatement(actor, { cellId: CELL, recipient: RECIPIENT, codeKeys, proof }), { code: "CEREMONY_PROOF_REFUSED" });
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM exomem_tenant_lock_keys")).rows[0]!.n, 0);
  });

  it("signs generation 1 only after the ceremony key and every active code key are registered", async () => {
    const codeKeys = await addCodeKeys();
    await register();
    const args = { recipient: RECIPIENT, codeKeys };
    const issued = await issue("firstTenantLockedStatement", args);
    const proof = proofFor(ceremonyKeys.privateKey, { op: "firstTenantLockedStatement", args, challenge: issued.challenge });
    const result = await signFirstTenantLockedStatement(actor, { cellId: CELL, recipient: RECIPIENT, codeKeys, proof });
    assert.equal(result.generation, 1);
    const verified = await jwtVerify(result.statement, grantKeys.publicKey, { audience: "exomem-cell-mode" });
    assert.equal(verified.payload.mode, "tenant_locked");
    assert.equal(verified.payload.recipient, RECIPIENT);
    assert.equal(verified.payload.cell_id, CELL);
    assert.equal(verified.payload.tenant_id, TENANT);
    assert.equal(verified.payload.generation, 1);
    assert.equal((await pool.query("SELECT first_tenant_locked_statement_at IS NOT NULL AS done FROM exomem_tenant_lock_keys WHERE cell_id = $1", [CELL])).rows[0]!.done, true);
    assert.equal(await keysSideRecords.lockOn(taggedSql(pool), TENANT), true);
  });

  it("waits for a reset finish's tenant lock before consuming or signing the first statement", async () => {
    const codeKeys = await addCodeKeys();
    await register();
    const args = { recipient: RECIPIENT, codeKeys };
    const issued = await issue("firstTenantLockedStatement", args);
    const proof = proofFor(ceremonyKeys.privateKey, { op: "firstTenantLockedStatement", args, challenge: issued.challenge });
    const resetLike = await pool.connect();
    try {
      await resetLike.query("BEGIN");
      await resetLike.query("SELECT id FROM exomem_tenants WHERE id = $1 FOR UPDATE", [TENANT]);
      const signing = signFirstTenantLockedStatement(actor, { cellId: CELL, recipient: RECIPIENT, codeKeys, proof });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(Number((await pool.query("SELECT mode_statement_generation FROM exomem_tenant_lock_keys WHERE cell_id = $1", [CELL])).rows[0]!.mode_statement_generation), 0);
      assert.equal((await pool.query("SELECT consumed_at FROM exomem_tenant_lock_challenges WHERE operation = 'firstTenantLockedStatement'")).rows[0]!.consumed_at, null);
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
    const proof = proofFor(ceremonyKeys.privateKey, { op: "firstTenantLockedStatement", args, challenge: issued.challenge });
    await assert.rejects(signFirstTenantLockedStatement(actor, { cellId: CELL, recipient: RECIPIENT, codeKeys: wrong, proof }), { code: "CEREMONY_PROOF_REFUSED" });
  });
});
