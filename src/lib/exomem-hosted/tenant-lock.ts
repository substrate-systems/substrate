/**
 * Tenant-lock control-plane core, dark behind `EXOMEM_TENANT_LOCK`.
 *
 * The ceremony proof uses `ceremony-proof.ts`'s one contract unchanged: an Ed25519 signature over
 * `ceremonyProofMessage`, whose v1 payload binds the operation, the JCS hash of its arguments, the
 * cell, the owner session, the one-use challenge and the proof's validity window. Registration is
 * the one bootstrapping case: its signature is verified with the public key being registered.
 * Every later proof verifies against the stored key. A challenge is issued only to the owning
 * owner session and is consumed in the same UPDATE that checks tenant, session, cell, operation,
 * argument hash, expiry and prior use. A bad signature commits the consume, so it buys no retry.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  ceremonyArgumentHash,
  ceremonyProofMessage,
  type CeremonyArguments,
  type CeremonyProof,
} from "./ceremony-proof";
import type { IssuedCeremonyOperation } from "../exomem/ceremony-protocol";
import { cloudX25519Recipient } from "../exomem/cloud-age-recipient";
import { loadCloudGrantSigningKey } from "./cloud-config";
import { signCloudJwt } from "./cloud-jwt";
import { applyReplaceCodeKeys, readCodeKeyInput } from "./code-keys";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { verifyEd25519 } from "./ed25519-verify";
import { takeFreshEmailCheck } from "./email-check";
import { exomemErrors } from "./errors";
import { lockFactorAccount, type FactorActor, type FactorAccount } from "./sign-in-factor-state";
import { queueTenantLockNotice, type TenantLockNoticeAccount } from "./tenant-lock-notices";
import { lockTotpPasses } from "./tenant-lock-totp";
import { tenantLockEnabled } from "./tenant-lock-switch";

export { tenantLockEnabled } from "./tenant-lock-switch";

/** The lock operations whose challenge `issueTenantLockChallenge` mints, from the shared table. */
export type LockCeremonyOperation = IssuedCeremonyOperation;
const CHALLENGE_LIFETIME_MS = 5 * 60_000;
const MODE_STATEMENT_LIFETIME_SECONDS = 72 * 3600;
const MODE_AUDIENCE = "exomem-cell-mode";
const HEX_32_BYTES = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LockArgs<O extends LockCeremonyOperation> = CeremonyArguments[O];
type Actor = Extract<FactorActor, { kind: "owner" }>;

function ceremonyArgumentsHash<O extends LockCeremonyOperation>(
  operation: O,
  args: LockArgs<O>
): Buffer {
  return Buffer.from(ceremonyArgumentHash(operation, args), "hex");
}

function b64urlBytes(value: unknown, length: number | null, name: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value))
    throw exomemErrors.invalidRequest();
  const bytes = Buffer.from(value, "base64url");
  if (
    bytes.toString("base64url") !== value ||
    (length !== null && bytes.length !== length) ||
    bytes.length === 0
  ) {
    throw exomemErrors.invalidRequest();
  }
  if (name === "wrap" && (bytes.length !== 61 || bytes[0] !== 1))
    throw exomemErrors.invalidRequest();
  return bytes;
}

function integerInRange(value: unknown, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw exomemErrors.invalidRequest();
  }
  return value as number;
}

function normalizeEnrolArguments(value: unknown): CeremonyArguments["enrolLockWrap"] {
  const input = value as Partial<CeremonyArguments["enrolLockWrap"]> | null;
  if (!input || typeof input !== "object") throw exomemErrors.invalidRequest();
  if (
    !["prf_passkey", "password", "recovery_code", "contact_code"].includes(String(input.method))
  ) {
    throw exomemErrors.invalidRequest();
  }
  const method = input.method as CeremonyArguments["enrolLockWrap"]["method"];
  b64urlBytes(input.wrap, 61, "wrap");
  const present = (key: string) => Object.hasOwn(input, key);
  if (
    !present("credentialId") ||
    !present("prfSalt") ||
    !present("password") ||
    !present("codeKey")
  ) {
    throw exomemErrors.invalidRequest();
  }
  if (method === "prf_passkey") {
    if (input.prfSalt === null) b64urlBytes(null, 32, "prfSalt");
    const credentialId = b64urlBytes(input.credentialId, null, "credentialId").toString(
      "base64url"
    );
    const prfSalt = b64urlBytes(input.prfSalt, 32, "prfSalt").toString("base64url");
    if (input.password !== null || input.codeKey !== null) throw exomemErrors.invalidRequest();
    return { method, wrap: input.wrap!, credentialId, prfSalt, password: null, codeKey: null };
  }
  if (method === "password") {
    const password = input.password as CeremonyArguments["enrolLockWrap"]["password"];
    if (!password || typeof password !== "object") throw exomemErrors.invalidRequest();
    b64urlBytes(password.salt, 16, "salt");
    b64urlBytes(password.checkPublicKey, 32, "checkPublicKey");
    const normalized = {
      salt: password.salt,
      memoryKiB: integerInRange(password.memoryKiB, 65_536, 262_144),
      iterations: integerInRange(password.iterations, 3, 8),
      parallelism: integerInRange(password.parallelism, 4, 8),
      checkPublicKey: password.checkPublicKey,
    };
    if (input.credentialId !== null || input.prfSalt !== null || input.codeKey !== null)
      throw exomemErrors.invalidRequest();
    return {
      method,
      wrap: input.wrap!,
      credentialId: null,
      prfSalt: null,
      password: normalized,
      codeKey: null,
    };
  }
  if (
    input.credentialId !== null ||
    input.prfSalt !== null ||
    input.password !== null ||
    !input.codeKey
  ) {
    throw exomemErrors.invalidRequest();
  }
  const codeKey = readCodeKeyInput(input.codeKey);
  const kind = method === "recovery_code" ? "recovery" : "contact";
  if (codeKey.kind !== kind) throw exomemErrors.invalidRequest();
  return { method, wrap: input.wrap!, credentialId: null, prfSalt: null, password: null, codeKey };
}

/** Normalizes one ceremony argument object exactly as the challenge hash commits to it. */
export function normalizeLockArguments<O extends LockCeremonyOperation>(
  operation: O,
  value: unknown
): LockArgs<O> {
  if (operation === "registerCeremonyKey") {
    const input = value as {
      publicKey?: unknown;
      keyCheckValue?: unknown;
      rootKeyVersion?: unknown;
    } | null;
    if (
      !input ||
      typeof input.publicKey !== "string" ||
      !HEX_32_BYTES.test(input.publicKey) ||
      typeof input.keyCheckValue !== "string" ||
      !/^[0-9a-f]{32}$/.test(input.keyCheckValue) ||
      input.rootKeyVersion !== 1
    ) {
      throw exomemErrors.invalidRequest();
    }
    return {
      publicKey: input.publicKey,
      keyCheckValue: input.keyCheckValue,
      rootKeyVersion: 1,
    } as unknown as LockArgs<O>;
  }
  if (operation === "enrolLockWrap")
    return normalizeEnrolArguments(value) as unknown as LockArgs<O>;
  if (operation === "removeLockWrap") {
    const input = value as { wrapId?: unknown } | null;
    if (!input || typeof input.wrapId !== "string" || !UUID.test(input.wrapId))
      throw exomemErrors.invalidRequest();
    return { wrapId: input.wrapId.toLowerCase() } as unknown as LockArgs<O>;
  }
  const input = value as { recipient?: unknown; codeKeys?: unknown } | null;
  const recipient = cloudX25519Recipient.safeParse(input?.recipient);
  if (
    !input ||
    !recipient.success ||
    !Array.isArray(input.codeKeys) ||
    input.codeKeys.length === 0 ||
    input.codeKeys.length > 2
  ) {
    throw exomemErrors.invalidRequest();
  }
  return {
    recipient: recipient.data,
    codeKeys: input.codeKeys.map(readCodeKeyInput),
  } as unknown as LockArgs<O>;
}

export function digestLockChallenge(challenge: string): Buffer {
  const bytes = Buffer.from(challenge, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== challenge)
    throw exomemErrors.invalidRequest();
  return createHash("sha256").update(bytes).digest();
}

export async function ownedCell(tenantId: string, cellId: string): Promise<void> {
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
): Promise<{ challenge: string; expiresAt: string; sessionId: string }> {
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
      ${digestLockChallenge(challenge)}, ${actor.tenantId}::uuid, ${actor.sessionId}::uuid,
      ${input.cellId}, ${input.operation}, ${ceremonyArgumentsHash(input.operation, args)}, ${expiresAt}
    )
  `;
  return { challenge, expiresAt: expiresAt.toISOString(), sessionId: actor.sessionId };
}

/**
 * Consumes a bound challenge in the same statement that checks it. The caller commits the consume
 * even when the signature then fails: a guess never makes the challenge reusable.
 */
export async function consumeLockChallenge<O extends LockCeremonyOperation>(
  tx: ExomemSql,
  actor: Actor,
  input: { cellId: string; operation: O; arguments: LockArgs<O>; proof: CeremonyProof }
): Promise<void> {
  const consumed = await tx`
    /* exomem:tenant-lock-consume-challenge */
    UPDATE exomem_tenant_lock_challenges
    SET consumed_at = now()
    WHERE challenge_digest = ${digestLockChallenge(input.proof.challenge)}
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

export function proofValid<O extends LockCeremonyOperation>(
  publicKey: Buffer,
  input: {
    cellId: string;
    operation: O;
    arguments: LockArgs<O>;
    sessionId: string;
    proof: CeremonyProof;
  }
): boolean {
  const now = Math.floor(Date.now() / 1000);
  if (
    !Number.isSafeInteger(input.proof.iat) ||
    !Number.isSafeInteger(input.proof.exp) ||
    input.proof.exp <= now ||
    input.proof.iat > now + 60 ||
    input.proof.exp > input.proof.iat + 300
  ) {
    return false;
  }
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

/**
 * Ends every live wait (`waiting` or `matured`) that the scope names. One statement serves the
 * ceremony and the cell-lock seam, so both end exactly the states a wait can still be used from.
 */
async function endLiveLockWaits(
  tx: ExomemSql,
  scope: { tenantId: string | null; cellId: string },
  reason: "ceremony" | "cell_locked"
): Promise<string[]> {
  const { rows } = await tx`
    /* exomem:tenant-lock-wait-end */
    UPDATE exomem_tenant_lock_waits
    SET state = 'cancelled', cancel_reason = ${reason}, ended_at = now()
    WHERE cell_id = ${scope.cellId}
      AND (${scope.tenantId}::uuid IS NULL OR tenant_id = ${scope.tenantId}::uuid)
      AND state IN ('waiting', 'matured')
    RETURNING wait_id
  `;
  return rows.map((row) => row.wait_id as string);
}

/**
 * Runs in a ceremony's transaction once its proof and factors passed: any unwrap ceremony cancels
 * the tenant's request without a secret for that cell, until the request is used. The cancel
 * notice tells the owner which request ended; the ceremony queues its own notice.
 */
export async function acceptLockCeremony(
  tx: ExomemSql,
  account: TenantLockNoticeAccount,
  cellId: string
): Promise<{ cancelledWaitIds: string[] }> {
  const cancelledWaitIds = await endLiveLockWaits(
    tx,
    { tenantId: account.tenantId, cellId },
    "ceremony"
  );
  for (const waitId of cancelledWaitIds) {
    await queueTenantLockNotice(tx, account, {
      change: "wait_cancelled",
      dedupeKey: `wait_cancelled:${waitId}`,
    });
  }
  return { cancelledWaitIds };
}

/**
 * SEAM for the cell lock-state reader (a later batch): call this in the transaction that records
 * the cell as `locking` or `locked`. A wait cannot outlive an unlocked cell, so the request ends
 * and the vault can no longer be exported. It queues no notice: the lock email of that batch is
 * the owner's notice. Cell ids are globally unique, so the cell alone scopes it.
 */
export async function endTenantLockWaitOnCellLocked(
  tx: ExomemSql,
  cellId: string
): Promise<{ endedWaitIds: string[] }> {
  return { endedWaitIds: await endLiveLockWaits(tx, { tenantId: null, cellId }, "cell_locked") };
}

export function requireLockActor(actor: FactorActor): asserts actor is Actor {
  if (!tenantLockEnabled() || actor.kind !== "owner") throw exomemErrors.notFound();
}

export function requireEnrolmentFinished(account: FactorAccount): void {
  if (account.pendingEnrolment) throw exomemErrors.notFound();
}

/** Registers the cell's ceremony public key once, proved by that key over the bound challenge. */
export async function registerTenantLockCeremonyKey(
  actor: Actor,
  input: {
    cellId: string;
    publicKey: string;
    keyCheckValue: string;
    rootKeyVersion: number;
    warningAcknowledged: boolean;
    proof: CeremonyProof;
  }
): Promise<void> {
  requireLockActor(actor);
  if (input.warningAcknowledged !== true) throw exomemErrors.invalidRequest();
  await ownedCell(actor.tenantId, input.cellId);
  const args = normalizeLockArguments("registerCeremonyKey", input);
  const key = Buffer.from(args.publicKey, "hex");
  const keyCheckValue = Buffer.from(args.keyCheckValue, "hex");
  const outcome = await withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    await consumeLockChallenge(tx, actor, {
      cellId: input.cellId,
      operation: "registerCeremonyKey",
      arguments: args,
      proof: input.proof,
    });
    if (
      !proofValid(key, {
        cellId: input.cellId,
        operation: "registerCeremonyKey",
        arguments: args,
        sessionId: actor.sessionId,
        proof: input.proof,
      })
    ) {
      return false;
    }
    const inserted = await tx`
      /* exomem:tenant-lock-register-ceremony-key */
      INSERT INTO exomem_tenant_lock_keys (
        cell_id, tenant_id, ceremony_public_key, ceremony_key_registered_at,
        key_check_value, root_key_version, warning_acknowledged_at
      )
      VALUES (
        ${input.cellId}, ${actor.tenantId}::uuid, ${key}, now(), ${keyCheckValue}, 1, now()
      )
      /* The version and the acknowledgement are invariant before enable, and the application role holds no UPDATE on them. */
      ON CONFLICT (cell_id) DO UPDATE SET
        ceremony_public_key = EXCLUDED.ceremony_public_key,
        ceremony_key_registered_at = EXCLUDED.ceremony_key_registered_at,
        key_check_value = EXCLUDED.key_check_value,
        saved_code_confirmed_at = NULL,
        updated_at = now()
      WHERE exomem_tenant_lock_keys.first_tenant_locked_statement_at IS NULL
      RETURNING cell_id
    `;
    if (inserted.rows.length !== 1) throw exomemErrors.codeKeyChangeRefused();
    await tx`
      /* exomem:tenant-lock-reset-abandoned-wraps */
      DELETE FROM exomem_tenant_lock_wraps
      WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
    `;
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

type ActiveCodeKeyRow = { id: string; kind: string; version: number; publicKey: string };
type WrapReadinessRow = {
  method: string;
  code_key_id: string | null;
  pending_code_key_kind: string | null;
  pending_code_key_version: number | null;
  pending_code_key_public_key: string | null;
  code_revoked_at: Date | null;
  passkey_revoked_at: Date | null;
};

function codeWrapMatchesActive(row: WrapReadinessRow, active: ActiveCodeKeyRow): boolean {
  if (row.code_key_id !== null) return row.code_key_id === active.id;
  return (
    row.pending_code_key_kind === active.kind &&
    row.pending_code_key_version === active.version &&
    row.pending_code_key_public_key === active.publicKey
  );
}

function lockReady(rows: WrapReadinessRow[], activeKeys: ActiveCodeKeyRow[]): boolean {
  const activeRecovery = activeKeys.find((key) => key.kind === "recovery");
  const activeContact = activeKeys.find((key) => key.kind === "contact");
  const recovery = rows.find((row) => row.method === "recovery_code");
  const contact = rows.find((row) => row.method === "contact_code");
  if (!activeRecovery || !recovery || !codeWrapMatchesActive(recovery, activeRecovery))
    return false;
  if (activeContact && (!contact || !codeWrapMatchesActive(contact, activeContact))) return false;
  if (rows.some((row) => row.code_key_id !== null && row.code_revoked_at !== null)) return false;
  return rows.some(
    (row) =>
      row.method === "password" || (row.method === "prf_passkey" && row.passkey_revoked_at === null)
  );
}

/**
 * Signs the cell's first tenant-locked mode statement after the fresh mailbox check, the ceremony
 * proof, the exact active code keys and the lock-readiness gates. Generation 1 and the enabled
 * notice commit before the signed JWT leaves the server.
 */
export async function signFirstTenantLockedStatement(
  actor: Actor,
  input: {
    cellId: string;
    recipient: string;
    codeKeys: unknown[];
    proof: CeremonyProof;
    totpCode?: string | null;
  }
): Promise<{ statement: string; generation: number; expiresAt: string }> {
  requireLockActor(actor);
  await ownedCell(actor.tenantId, input.cellId);
  const signingKey = loadCloudGrantSigningKey();
  if (!signingKey) throw exomemErrors.cloudConfigurationInvalid();
  const args = normalizeLockArguments("firstTenantLockedStatement", {
    recipient: input.recipient,
    codeKeys: input.codeKeys,
  });
  const outcome = await withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    requireEnrolmentFinished(account);
    if (!(await lockTotpPasses(tx, account, input.totpCode ?? null))) {
      throw exomemErrors.factorRefused();
    }
    if (!(await takeFreshEmailCheck(tx, actor))) throw exomemErrors.emailCheckRequired();
    await consumeLockChallenge(tx, actor, {
      cellId: input.cellId,
      operation: "firstTenantLockedStatement",
      arguments: args,
      proof: input.proof,
    });
    const stored = await tx`
      /* exomem:tenant-lock-statement-key */
      SELECT ceremony_public_key, warning_acknowledged_at, saved_code_confirmed_at
      FROM exomem_tenant_lock_keys
      WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
        AND ceremony_public_key IS NOT NULL AND first_tenant_locked_statement_at IS NULL
      FOR UPDATE
    `;
    const keyRow = stored.rows[0] as
      | {
          ceremony_public_key: Uint8Array;
          warning_acknowledged_at: Date | null;
          saved_code_confirmed_at: Date | null;
        }
      | undefined;
    if (!(keyRow?.ceremony_public_key instanceof Uint8Array))
      return { refused: "ceremony" as const };
    const valid = proofValid(Buffer.from(keyRow.ceremony_public_key), {
      cellId: input.cellId,
      operation: "firstTenantLockedStatement",
      arguments: args,
      sessionId: actor.sessionId,
      proof: input.proof,
    });
    if (!valid) return { refused: "ceremony" as const };

    const pending = await tx`
      /* exomem:tenant-lock-pending-code-wraps */
      SELECT wrap_id, pending_code_key_kind AS kind, pending_code_key_version AS version,
             lower(encode(pending_code_key_public_key, 'hex')) AS "publicKey"
      FROM exomem_tenant_lock_wraps
      WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
        AND pending_code_key_kind IS NOT NULL
      ORDER BY created_at, wrap_id
      FOR UPDATE
    `;
    const pendingRows = pending.rows as {
      wrap_id: string;
      kind: string;
      version: number;
      publicKey: string;
    }[];
    const active = await tx`
      /* exomem:tenant-lock-active-code-keys */
      SELECT id, kind, version, lower(encode(public_key, 'hex')) AS "publicKey" FROM exomem_code_keys
      WHERE tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL
    `;
    const effectiveKeys: ActiveCodeKeyRow[] = [
      ...(active.rows as ActiveCodeKeyRow[]).filter(
        (key) => !pendingRows.some((pendingKey) => pendingKey.kind === key.kind)
      ),
      ...pendingRows.map((key) => ({ ...key, id: "" })),
    ];
    const hasRecovery = effectiveKeys.some((key) => key.kind === "recovery");
    if (!hasRecovery || !sameCodeKeys(effectiveKeys, args.codeKeys))
      return { refused: "ceremony" as const };
    const wraps = await tx`
      /* exomem:tenant-lock-readiness-wraps */
      SELECT wrap.method, wrap.code_key_id,
             wrap.pending_code_key_kind, wrap.pending_code_key_version,
             lower(encode(wrap.pending_code_key_public_key, 'hex')) AS pending_code_key_public_key,
             code_key.revoked_at AS code_revoked_at,
             passkey.revoked_at AS passkey_revoked_at
      FROM exomem_tenant_lock_wraps AS wrap
      LEFT JOIN exomem_code_keys AS code_key ON code_key.id = wrap.code_key_id
      LEFT JOIN exomem_passkeys AS passkey ON passkey.credential_id = wrap.credential_id
      WHERE wrap.cell_id = ${input.cellId} AND wrap.tenant_id = ${actor.tenantId}::uuid
    `;
    if (
      keyRow.warning_acknowledged_at === null ||
      keyRow.saved_code_confirmed_at === null ||
      !lockReady(wraps.rows as WrapReadinessRow[], effectiveKeys)
    ) {
      return { refused: "not_ready" as const };
    }
    for (const row of pendingRows) {
      const key = readCodeKeyInput(row);
      const [codeKeyId] = await applyReplaceCodeKeys(tx, account, [key]);
      await tx`
        /* exomem:tenant-lock-apply-pending-code-key */
        UPDATE exomem_tenant_lock_wraps
        SET code_key_id = ${codeKeyId}::uuid,
            pending_code_key_kind = NULL,
            pending_code_key_version = NULL,
            pending_code_key_public_key = NULL
        WHERE wrap_id = ${row.wrap_id}::uuid
      `;
    }
    const generation = await tx`
      /* exomem:tenant-lock-first-statement */
      UPDATE exomem_tenant_lock_keys
      SET mode_statement_generation = 1, first_tenant_locked_statement_at = now(),
          enable_notice_queued_at = now(), updated_at = now()
      WHERE cell_id = ${input.cellId} AND tenant_id = ${actor.tenantId}::uuid
        AND mode_statement_generation = 0 AND first_tenant_locked_statement_at IS NULL
      RETURNING mode_statement_generation
    `;
    if (generation.rows.length !== 1) return { refused: "ceremony" as const };
    await queueTenantLockNotice(tx, account, {
      change: "lock_enabled",
      dedupeKey: `lock_enabled:${input.cellId}`,
    });
    const now = Math.floor(Date.now() / 1000);
    const statement = await signCloudJwt(
      {
        mode: "tenant_locked",
        recipient: input.recipient,
        cell_id: input.cellId,
        tenant_id: actor.tenantId,
        generation: 1,
      },
      {
        key: signingKey,
        audience: MODE_AUDIENCE,
        lifetimeSeconds: MODE_STATEMENT_LIFETIME_SECONDS,
        now,
      }
    );
    return {
      refused: false as const,
      statement,
      generation: 1,
      expiresAt: new Date((now + MODE_STATEMENT_LIFETIME_SECONDS) * 1000).toISOString(),
    };
  });
  if (outcome.refused === "not_ready") throw exomemErrors.tenantLockNotReady();
  if (outcome.refused) throw exomemErrors.ceremonyProofRefused();
  return {
    statement: outcome.statement,
    generation: outcome.generation,
    expiresAt: outcome.expiresAt,
  };
}
