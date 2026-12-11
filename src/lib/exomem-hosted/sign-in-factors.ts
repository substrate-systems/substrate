/**
 * The interface the keys side calls (decision 10, tasks 6.1-6.3). Every operation takes an owner
 * session; a recovery session cannot reach one. A change carries a ceremony proof while the keys
 * side's tenant lock is on, and otherwise either a proof or decision 12's factor check (decision
 * 8's mailbox proof on an account without a factor).
 *
 * The keys side's records (each cell's ceremony public key, the lock state and the re-key's new
 * cell) do not exist in this repository yet; callers pass them as `KeysSideRecords`, and the
 * default refuses every proof.
 */

import { applyAddCodeKey, applyReplaceCodeKeys, applyRevokeCodeKey, revokeActiveCodeKeys } from "./code-keys";
import {
  keysSideRecords,
  verifyCeremonyProof,
  type CeremonyArguments,
  type CeremonyOperation,
  type CeremonyProof,
  type CodeKeyInput,
  type KeysSideRecords,
} from "./ceremony-proof";
import { cancelAppEnrolment, checkAppInSession, removeConfirmedApp } from "./authenticator-app";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { passEmailCheck as passCheck, sendEmailCheck as sendCheck, takeFreshEmailCheck as takeFresh } from "./email-check";
import { exomemErrors } from "./errors";
import { emitAccessEvent } from "./http";
import { passkeyView, revokePasskeyRow, type PasskeyView } from "./passkeys";
import { signInFactorSettings, totpSeedKeyRing } from "./sign-in-factor-settings";
import {
  authorizeFactorChange,
  lockFactorAccount,
  queueFactorNotice,
  type ActorSession,
  type AuthMethod,
  type FactorAccount,
  type FactorActor,
} from "./sign-in-factor-state";
import { acceptLockCeremony } from "./tenant-lock";

/** An owner session as the keys side holds it. */
export type OwnerSession = { id: string; tenantId: string; userId: string; reviewerCredentialId?: string | null };

type OwnerActor = Extract<FactorActor, { kind: "owner" }>;

function ownerActor(session: OwnerSession): OwnerActor {
  return {
    kind: "owner",
    sessionId: session.id,
    tenantId: session.tenantId,
    userId: session.userId,
    reviewer: Boolean(session.reviewerCredentialId),
  };
}

/**
 * The account's one live cell: the mapping's unique index allows at most one non-deleted row per
 * tenant, so more than one means the mapping broke — refuse rather than pick an arbitrary one.
 */
async function accountCell(tx: ExomemSql, tenantId: string): Promise<string | null> {
  const { rows } = await tx`
    /* exomem:sign-in-factors-account-cell */
    SELECT exomem_cloud_active_cell_id(${tenantId}::uuid) AS cell_id
  `;
  return (rows[0] as { cell_id: string | null } | undefined)?.cell_id ?? null;
}

/**
 * Locks the account (unless the caller already did) and authorizes one change: a proof against
 * the account's cell when one is given or the lock is on, otherwise the change's factor check or
 * mailbox proof.
 */
async function authorizeKeysSideChange<O extends CeremonyOperation>(
  tx: ExomemSql,
  input: {
    actor: OwnerActor;
    locked?: { account: FactorAccount; session: ActorSession };
    op: O;
    args: CeremonyArguments[O];
    proof: CeremonyProof | null;
    records: KeysSideRecords;
    cell?: "account" | "rekey";
  }
): Promise<FactorAccount> {
  const { actor } = input;
  const { account, session } = input.locked ?? (await lockFactorAccount(tx, actor));
  const lockOn = await input.records.lockOn(tx, account.tenantId);
  if (lockOn && (input.op === "addCodeKey" || input.op === "revokeCodeKey" || input.op === "replaceCodeKeys")) {
    throw exomemErrors.codeKeyChangeRefused();
  }
  if (input.proof || lockOn || input.cell === "rekey") {
    const cell =
      input.cell === "rekey" ? await input.records.rekeyNewCell(tx, account.tenantId) : await accountCell(tx, account.tenantId);
    try {
      await verifyCeremonyProof(tx, { op: input.op, args: input.args, sessionId: actor.sessionId, cell, proof: input.proof, records: input.records });
    } catch (error) {
      emitAccessEvent({ event: "access.ceremony_proof.refused", outcome: "denied", tenantId: account.tenantId, reason: input.op });
      throw error;
    }
    // A ceremony of the account's cell is an unlock: it cancels a live request without a secret,
    // as every lock ceremony does. The re-key's proof is by the new cell, which holds no request.
    if (input.cell !== "rekey" && cell) await acceptLockCeremony(tx, account, cell);
    return account;
  }
  const change = input.op === "revokePasskey" || input.op === "removeApp" ? "remove_factor" : "code_key";
  await authorizeFactorChange(tx, { actor, account, session, change, factorsOn: signInFactorSettings().factorsOn });
  return account;
}

/** One passkey of the session's account by credential ID (unpadded base64url), active or revoked. */
export async function findPasskey(session: OwnerSession, credentialId: string): Promise<PasskeyView | null> {
  const { rows } = await executeExomemSql`
    /* exomem:find-passkey */
    SELECT passkey.id, passkey.credential_id, passkey.name, passkey.attachment, passkey.transports,
           passkey.aaguid::text AS aaguid, passkey.backup_eligible, passkey.backup_state, passkey.user_verified,
           passkey.prf_enabled, passkey.created_at, passkey.last_used_at, passkey.revoked_at, passkey.revoked_cause
    FROM exomem_passkeys AS passkey
    JOIN exomem_sessions AS session ON session.tenant_id = passkey.tenant_id
    WHERE session.id = ${session.id}::uuid AND session.revoked_at IS NULL AND session.expires_at > now()
      AND passkey.credential_id = ${Buffer.from(credentialId, "base64url")}
  `;
  const row = rows[0];
  return row ? passkeyView(row as Parameters<typeof passkeyView>[0]) : null;
}

export async function listPasskeys(session: OwnerSession): Promise<PasskeyView[]> {
  const { rows } = await executeExomemSql`
    /* exomem:keys-side-list-passkeys */
    SELECT passkey.id, passkey.credential_id, passkey.name, passkey.attachment, passkey.transports,
           passkey.aaguid::text AS aaguid, passkey.backup_eligible, passkey.backup_state, passkey.user_verified,
           passkey.prf_enabled, passkey.created_at, passkey.last_used_at, passkey.revoked_at, passkey.revoked_cause
    FROM exomem_passkeys AS passkey
    JOIN exomem_sessions AS session ON session.tenant_id = passkey.tenant_id
    WHERE session.id = ${session.id}::uuid AND session.revoked_at IS NULL AND session.expires_at > now()
    ORDER BY passkey.created_at
  `;
  return (rows as Parameters<typeof passkeyView>[0][]).map(passkeyView);
}

/**
 * Revokes one active passkey: by credential ID for the keys side, by row ID for Home. Under the
 * tenant lock the change needs the cell's `revokePasskey` proof over the credential ID.
 */
async function revokeOnePasskey(
  actor: OwnerActor,
  target: { credentialId: string } | { id: string },
  proof: CeremonyProof | null,
  records: KeysSideRecords
): Promise<void> {
  await withExomemTransaction(async (tx) => {
    const locked = await lockFactorAccount(tx, actor);
    // The proof binds the credential ID, so Home's row ID is resolved to it first.
    const credentialId =
      "credentialId" in target ? target.credentialId : await activePasskeyCredential(tx, locked.account.tenantId, target.id);
    if (credentialId === null) throw exomemErrors.notFound();
    const account = await authorizeKeysSideChange(tx, { actor, locked, op: "revokePasskey", args: { credentialId }, proof, records });
    const removed = await revokePasskeyRow(tx, {
      tenantId: account.tenantId,
      where: { credentialId: Buffer.from(credentialId, "base64url") },
      cause: proof ? "keys_side" : "owner",
    });
    await queueFactorNotice(tx, account, { change: "passkey_removed", factorName: removed.name, dedupeKey: `passkey_removed:${removed.id}` });
  });
  emitAccessEvent({ event: "access.factor.removed", outcome: "succeeded", tenantId: actor.tenantId, reason: "passkey" });
}

async function activePasskeyCredential(tx: ExomemSql, tenantId: string, passkeyId: string): Promise<string | null> {
  const { rows } = await tx`
    /* exomem:active-passkey-credential */
    SELECT credential_id FROM exomem_passkeys
    WHERE id = ${passkeyId}::uuid AND tenant_id = ${tenantId}::uuid AND revoked_at IS NULL
  `;
  return (rows[0] as { credential_id: Buffer } | undefined)?.credential_id.toString("base64url") ?? null;
}

export async function revokePasskey(
  session: OwnerSession,
  credentialId: string,
  proof: CeremonyProof | null,
  records: KeysSideRecords = keysSideRecords
): Promise<void> {
  await revokeOnePasskey(ownerActor(session), { credentialId }, proof, records);
}

/** Home's removal of a passkey by its row ID: the same change as the keys side's revoke. */
export async function removePasskey(
  actor: FactorActor,
  passkeyId: string,
  proof: CeremonyProof | null,
  records: KeysSideRecords = keysSideRecords
): Promise<void> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  await revokeOnePasskey(actor, { id: passkeyId }, proof, records);
}

/**
 * Removes the authenticator app, or cancels an unconfirmed enrolment. A confirmed app is a factor:
 * under the tenant lock its removal needs the cell's `removeApp` proof. The proof is the only
 * check on that path, so a bad one never reaches the app's code or its miss counter.
 */
export async function removeAuthenticatorApp(
  actor: FactorActor,
  proof: CeremonyProof | null,
  records: KeysSideRecords = keysSideRecords
): Promise<void> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  const removed = await withExomemTransaction(async (tx) => {
    const locked = await lockFactorAccount(tx, actor);
    const app = locked.account.app;
    if (!app) throw exomemErrors.notFound();
    // An unconfirmed enrolment grants nothing, so its cancel needs no proof, under the lock too.
    if (!app.confirmed) {
      await cancelAppEnrolment(tx, app.id);
      return false;
    }
    const account = await authorizeKeysSideChange(tx, { actor, locked, op: "removeApp", args: {}, proof, records });
    await removeConfirmedApp(tx, account, app.id);
    return true;
  });
  if (removed) emitAccessEvent({ event: "access.factor.removed", outcome: "succeeded", tenantId: actor.tenantId, reason: "totp" });
}

/**
 * Both re-keys: revokes every active passkey not in `keep`, revokes every code key and adds the new
 * ones, under a proof by the re-key's new cell.
 */
export async function completeRekey(
  session: OwnerSession,
  args: { keep: string[]; codeKeys: CodeKeyInput[] },
  proof: CeremonyProof | null,
  records: KeysSideRecords = keysSideRecords
): Promise<{ codeKeyIds: string[] }> {
  const ids = await withExomemTransaction(async (tx) => {
    const account = await authorizeKeysSideChange(tx, { actor: ownerActor(session), op: "completeRekey", args, proof, records, cell: "rekey" });
    const keep = args.keep.map((id) => Buffer.from(id, "base64url"));
    await tx`
      /* exomem:rekey-revoke-passkeys */
      UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'keys_side'
      WHERE tenant_id = ${account.tenantId}::uuid AND revoked_at IS NULL
        AND NOT (credential_id = ANY (${keep}::bytea[]))
    `;
    if (args.codeKeys.length > 0) return applyReplaceCodeKeys(tx, account, args.codeKeys, { revokeKinds: "all" });
    // Decision 10: a re-key minting no code keys still revokes every active one the account held.
    const revoked = await revokeActiveCodeKeys(tx, account.tenantId, null);
    if (revoked.length > 0) {
      await queueFactorNotice(tx, account, { change: "code_key_revoked", dedupeKey: `code_key_revoked:rekey:${revoked.join(",")}` });
    }
    return [];
  });
  emitAccessEvent({ event: "access.code_key.changed", outcome: "succeeded", tenantId: session.tenantId, reason: "rekey" });
  return { codeKeyIds: ids };
}

export async function addCodeKey(
  session: OwnerSession,
  key: CodeKeyInput,
  proof: CeremonyProof | null,
  records: KeysSideRecords = keysSideRecords
): Promise<{ codeKeyId: string }> {
  const codeKeyId = await withExomemTransaction(async (tx) => {
    const account = await authorizeKeysSideChange(tx, { actor: ownerActor(session), op: "addCodeKey", args: key, proof, records });
    return applyAddCodeKey(tx, account, key);
  });
  emitAccessEvent({ event: "access.code_key.changed", outcome: "succeeded", tenantId: session.tenantId, reason: "add" });
  return { codeKeyId };
}

export async function revokeCodeKey(
  session: OwnerSession,
  codeKeyId: string,
  proof: CeremonyProof | null,
  records: KeysSideRecords = keysSideRecords
): Promise<void> {
  await withExomemTransaction(async (tx) => {
    const account = await authorizeKeysSideChange(tx, { actor: ownerActor(session), op: "revokeCodeKey", args: { codeKeyId: codeKeyId.toLowerCase() }, proof, records });
    await applyRevokeCodeKey(tx, account, codeKeyId);
  });
  emitAccessEvent({ event: "access.code_key.changed", outcome: "succeeded", tenantId: session.tenantId, reason: "revoke" });
}

export async function replaceCodeKeys(
  session: OwnerSession,
  codeKeys: CodeKeyInput[],
  proof: CeremonyProof | null,
  records: KeysSideRecords = keysSideRecords
): Promise<{ codeKeyIds: string[] }> {
  const ids = await withExomemTransaction(async (tx) => {
    const account = await authorizeKeysSideChange(tx, { actor: ownerActor(session), op: "replaceCodeKeys", args: { codeKeys }, proof, records });
    return applyReplaceCodeKeys(tx, account, codeKeys);
  });
  emitAccessEvent({ event: "access.code_key.changed", outcome: "succeeded", tenantId: session.tenantId, reason: "replace" });
  return { codeKeyIds: ids };
}

export async function checkTotp(session: OwnerSession, code: string): Promise<void> {
  await checkAppInSession(ownerActor(session), code, totpSeedKeyRing());
}

export async function sendEmailCheck(session: OwnerSession): Promise<{ expiresAt: string }> {
  return sendCheck(ownerActor(session));
}

export async function passEmailCheck(session: OwnerSession, code: string): Promise<void> {
  return passCheck(ownerActor(session), code);
}

export async function takeFreshEmailCheck(session: OwnerSession): Promise<boolean> {
  return withExomemTransaction((tx) => takeFresh(tx, ownerActor(session)));
}

export type SessionAuthentication = {
  sessionId: string;
  authenticatedAt: string | null;
  methods: AuthMethod[];
  factorCheckedAt: string | null;
};

export async function sessionAuthentication(session: OwnerSession): Promise<SessionAuthentication> {
  const { rows } = await executeExomemSql`
    /* exomem:session-authentication */
    SELECT id, authenticated_at, auth_methods, factor_checked_at FROM exomem_sessions
    WHERE id = ${session.id}::uuid AND tenant_id = ${session.tenantId}::uuid
      AND revoked_at IS NULL AND expires_at > now()
  `;
  const row = rows[0] as
    | { id: string; authenticated_at: Date | null; auth_methods: AuthMethod[]; factor_checked_at: Date | null }
    | undefined;
  if (!row) throw exomemErrors.sessionInvalid();
  return {
    sessionId: row.id,
    authenticatedAt: row.authenticated_at?.toISOString() ?? null,
    methods: row.auth_methods,
    factorCheckedAt: row.factor_checked_at?.toISOString() ?? null,
  };
}
