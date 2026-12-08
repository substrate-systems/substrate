/**
 * Tenant-lock control-plane core, dark behind `EXOMEM_TENANT_LOCK`.
 *
 * The first-statement proof uses `ceremony-proof.ts`'s one contract unchanged: an Ed25519
 * signature over `ceremonyProofMessage`, whose v1 payload binds the operation, the JCS hash of
 * its arguments, the cell, the owner session, the one-use challenge and the proof's validity
 * window. Registration is the one bootstrapping case: its signature is verified with the public
 * key being registered. Every later proof verifies against the stored key. A challenge is issued
 * only to the owning owner session and is consumed in the same UPDATE that checks tenant, session,
 * cell, operation, argument hash, expiry and prior use.
 *
 * The first mode statement itself is the existing platform statement: an Ed25519 JWT signed by
 * the operation-grant key, audience `exomem-cell-mode`, claims `mode` (`tenant_locked`),
 * `recipient`, `cell_id`, `tenant_id`, `generation` and the ordinary `iat`/`exp`/`jti`. The
 * integration test verifies those exact claims against the public key.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  ceremonyArgumentHash,
  ceremonyProofMessage,
  type CeremonyArguments,
  type CeremonyProof,
} from "./ceremony-proof";
import { cloudX25519Recipient } from "../exomem/cloud-age-recipient";
import { loadCloudGrantSigningKey } from "./cloud-config";
import { signCloudJwt } from "./cloud-jwt";
import { readCodeKeyInput } from "./code-keys";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { verifyEd25519 } from "./ed25519-verify";
import { tenantLockEnabled } from "./tenant-lock-switch";
import { exomemErrors } from "./errors";

export { tenantLockEnabled } from "./tenant-lock-switch";

export type LockCeremonyOperation = "registerCeremonyKey" | "firstTenantLockedStatement";
const CHALLENGE_LIFETIME_MS = 5 * 60_000;
const MODE_STATEMENT_LIFETIME_SECONDS = 72 * 3600;
const MODE_AUDIENCE = "exomem-cell-mode";

type LockArgs<O extends LockCeremonyOperation> = CeremonyArguments[O];
type Actor = { kind: "owner"; sessionId: string; tenantId: string };

function ceremonyArgumentsHash<O extends LockCeremonyOperation>(operation: O, args: LockArgs<O>): Buffer {
  return Buffer.from(ceremonyArgumentHash(operation, args), "hex");
}


function normalizeLockArguments<O extends LockCeremonyOperation>(operation: O, value: unknown): LockArgs<O> {
  if (operation === "registerCeremonyKey") {
    const input = value as { publicKey?: unknown } | null;
    if (!input || typeof input.publicKey !== "string" || !/^[0-9a-f]{64}$/.test(input.publicKey)) {
      throw exomemErrors.invalidRequest();
    }
    return { publicKey: input.publicKey } as unknown as LockArgs<O>;
  }
  const input = value as { recipient?: unknown; codeKeys?: unknown } | null;
  const recipient = cloudX25519Recipient.safeParse(input?.recipient);
  if (!input || !recipient.success || !Array.isArray(input.codeKeys) || input.codeKeys.length === 0 || input.codeKeys.length > 2) {
    throw exomemErrors.invalidRequest();
  }
  return { recipient: recipient.data, codeKeys: input.codeKeys.map(readCodeKeyInput) } as unknown as LockArgs<O>;
}

function digestChallenge(challenge: string): Buffer {
  const bytes = Buffer.from(challenge, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== challenge) throw exomemErrors.invalidRequest();
  return createHash("sha256").update(bytes).digest();
}

async function ownedCell(tenantId: string, cellId: string): Promise<void> {
  const { rows } = await executeExomemSql`
    /* exomem:tenant-lock-owned-cell */
    SELECT 1 AS present FROM exomem_cloud_cells
    WHERE tenant_id = ${tenantId}::uuid AND cell_id = ${cellId} AND desired_state <> 'deleted'
  `;
  if (rows.length !== 1) throw exomemErrors.notFound();
}

/** Issues the platform challenge for one lock ceremony operation, bound before it leaves the server. */
export async function issueTenantLockChallenge<O extends LockCeremonyOperation>(
  actor: Actor,
  input: { cellId: string; operation: O; arguments: LockArgs<O> }
): Promise<{ challenge: string; expiresAt: string }> {
  if (!tenantLockEnabled() || actor.kind !== "owner") throw exomemErrors.notFound();
  await ownedCell(actor.tenantId, input.cellId);
  const args = normalizeLockArguments(input.operation, input.arguments);
  const challenge = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + CHALLENGE_LIFETIME_MS);
  await executeExomemSql`
    /* exomem:tenant-lock-issue-challenge */
    INSERT INTO exomem_tenant_lock_challenges (
      challenge_digest, tenant_id, session_id, cell_id, operation, argument_hash, expires_at
    ) VALUES (
      ${digestChallenge(challenge)}, ${actor.tenantId}::uuid, ${actor.sessionId}::uuid,
      ${input.cellId}, ${input.operation}, ${ceremonyArgumentsHash(input.operation, args)}, ${expiresAt}
    )
  `;
  return { challenge, expiresAt: expiresAt.toISOString() };
}

/**
 * Consumes a bound challenge in the same statement that checks it. The caller commits the consume
 * even when the signature then fails: a guess never makes the challenge reusable.
 */
async function consumeLockChallenge<O extends LockCeremonyOperation>(
  tx: ExomemSql,
  actor: Actor,
  input: { cellId: string; operation: O; arguments: LockArgs<O>; proof: CeremonyProof }
): Promise<void> {
  const consumed = await tx`
    /* exomem:tenant-lock-consume-challenge */
    UPDATE exomem_tenant_lock_challenges
    SET consumed_at = now()
    WHERE challenge_digest = ${digestChallenge(input.proof.challenge)}
      AND tenant_id = ${actor.tenantId}::uuid
      AND session_id = ${actor.sessionId}::uuid
      AND cell_id = ${input.cellId}
      AND operation = ${input.operation}
      AND argument_hash = ${ceremonyArgumentsHash(input.operation, input.arguments)}
      AND expires_at > now()
      AND consumed_at IS NULL
    RETURNING challenge_digest
  `;
  if (consumed.rows.length !== 1) throw exomemErrors.ceremonyProofRefused();
}

function proofValid<O extends LockCeremonyOperation>(
  publicKey: Buffer,
  input: { cellId: string; operation: O; arguments: LockArgs<O>; sessionId: string; proof: CeremonyProof }
): boolean {
  const now = Math.floor(Date.now() / 1000);
  if (
    !Number.isSafeInteger(input.proof.iat) ||
    !Number.isSafeInteger(input.proof.exp) ||
    input.proof.exp <= now ||
    input.proof.iat > now + 60 ||
    input.proof.exp > input.proof.iat + 300
  ) return false;
  const message = ceremonyProofMessage({
    op: input.operation,
    argumentHash: ceremonyArgumentHash(input.operation, input.arguments),
    cell: input.cellId,
    sessionId: input.sessionId,
    challenge: input.proof.challenge,
    iat: input.proof.iat,
    exp: input.proof.exp,
  });
  return verifyEd25519(publicKey, message, Buffer.from(input.proof.signature, "base64url"));
}

/** Registers the cell's ceremony public key once, proved by that key over the bound challenge. */
export async function registerTenantLockCeremonyKey(
  actor: Actor,
  input: { cellId: string; publicKey: string; proof: CeremonyProof }
): Promise<void> {
  if (!tenantLockEnabled() || actor.kind !== "owner") throw exomemErrors.notFound();
  if (!/^[0-9a-f]{64}$/.test(input.publicKey)) throw exomemErrors.invalidRequest();
  await ownedCell(actor.tenantId, input.cellId);
  const args = { publicKey: input.publicKey };
  const key = Buffer.from(input.publicKey, "hex");
  const outcome = await withExomemTransaction(async (tx) => {
    await consumeLockChallenge(tx, actor, { cellId: input.cellId, operation: "registerCeremonyKey", arguments: args, proof: input.proof });
    if (!proofValid(key, { cellId: input.cellId, operation: "registerCeremonyKey", arguments: args, sessionId: actor.sessionId, proof: input.proof })) return false;
    const inserted = await tx`
      /* exomem:tenant-lock-register-ceremony-key */
      INSERT INTO exomem_tenant_lock_keys (cell_id, tenant_id, ceremony_public_key, ceremony_key_registered_at)
      VALUES (${input.cellId}, ${actor.tenantId}::uuid, ${key}, now())
      ON CONFLICT (cell_id) DO NOTHING
      RETURNING cell_id
    `;
    if (inserted.rows.length !== 1) throw exomemErrors.codeKeyChangeRefused();
    return true;
  });
  if (!outcome) throw exomemErrors.ceremonyProofRefused();
}

function sameCodeKeys(stored: readonly unknown[], offered: readonly unknown[]): boolean {
  const normalize = (key: unknown) => JSON.stringify(readCodeKeyInput(key));
  const left = stored.map(normalize).sort();
  const right = offered.map(normalize).sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Signs the cell's first tenant-locked mode statement after both gates: the ceremony key exists
 * and proves this call, and the active sign-in public keys exactly match the code keys the client
 * names. Generation 1 is recorded before the signed JWT leaves the server.
 */
export async function signFirstTenantLockedStatement(
  actor: Actor,
  input: { cellId: string; recipient: string; codeKeys: unknown[]; proof: CeremonyProof }
): Promise<{ statement: string; generation: number; expiresAt: string }> {
  if (!tenantLockEnabled() || actor.kind !== "owner") throw exomemErrors.notFound();
  await ownedCell(actor.tenantId, input.cellId);
  const signingKey = loadCloudGrantSigningKey();
  if (!signingKey) throw exomemErrors.cloudConfigurationInvalid();
  const args = normalizeLockArguments("firstTenantLockedStatement", { recipient: input.recipient, codeKeys: input.codeKeys }) as CeremonyArguments["firstTenantLockedStatement"];
  const codeKeys = args.codeKeys;
  const outcome = await withExomemTransaction(async (tx) => {
    // Same lock order as sign-in reset finish and code-key changes: tenant first, then the
    // tenant-lock row. Taking the tenant row here makes lockOn's FOR UPDATE wait until the
    // statement generation is committed, so neither writer can miss the other's state.
    await tx`SELECT id FROM exomem_tenants WHERE id = ${actor.tenantId}::uuid FOR UPDATE`;
    await consumeLockChallenge(tx, actor, { cellId: input.cellId, operation: "firstTenantLockedStatement", arguments: args, proof: input.proof });
    const stored = await tx`
      /* exomem:tenant-lock-statement-key */
      SELECT ceremony_public_key FROM exomem_tenant_lock_keys
      WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
        AND ceremony_public_key IS NOT NULL AND first_tenant_locked_statement_at IS NULL
      FOR UPDATE
    `;
    const publicKey = stored.rows[0]?.ceremony_public_key;
    if (!(publicKey instanceof Uint8Array)) return { refused: true as const };
    const valid = proofValid(Buffer.from(publicKey), { cellId: input.cellId, operation: "firstTenantLockedStatement", arguments: args, sessionId: actor.sessionId, proof: input.proof });
    const active = await tx`
      /* exomem:tenant-lock-active-code-keys */
      SELECT kind, version, lower(encode(public_key, 'hex')) AS "publicKey" FROM exomem_code_keys
      WHERE tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL
    `;
    const hasRecovery = (active.rows as { kind: string }[]).some((key) => key.kind === "recovery");
    if (!valid || !hasRecovery || !sameCodeKeys(active.rows, codeKeys)) return { refused: true as const };
    const generation = await tx`
      /* exomem:tenant-lock-first-statement */
      UPDATE exomem_tenant_lock_keys
      SET mode_statement_generation = 1, first_tenant_locked_statement_at = now(), updated_at = now()
      WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
        AND mode_statement_generation = 0 AND first_tenant_locked_statement_at IS NULL
      RETURNING mode_statement_generation
    `;
    if (generation.rows.length !== 1) return { refused: true as const };
    const now = Math.floor(Date.now() / 1000);
    const statement = await signCloudJwt(
      { mode: "tenant_locked", recipient: input.recipient, cell_id: input.cellId, tenant_id: actor.tenantId, generation: 1 },
      { key: signingKey, audience: MODE_AUDIENCE, lifetimeSeconds: MODE_STATEMENT_LIFETIME_SECONDS, now }
    );
    return { refused: false as const, statement, generation: 1, expiresAt: new Date((now + MODE_STATEMENT_LIFETIME_SECONDS) * 1000).toISOString() };
  });
  if (outcome.refused) throw exomemErrors.ceremonyProofRefused();
  return { statement: outcome.statement, generation: outcome.generation, expiresAt: outcome.expiresAt };
}
