/**
 * Decision 10's ceremony proofs: the keys side's signed replacement for the 15-minute factor
 * check. Sign-in rebuilds the signed message from the call itself, so a proof made for another
 * call, session, argument list or cell fails the signature.
 */

import type { ExomemSql } from "./db";
import { verifyEd25519 } from "./ed25519-verify";
import { exomemErrors } from "./errors";
import { consumeChallengeDigest } from "./sign-in-challenge";
import { tenantLockEnabled } from "./tenant-lock-switch";
import { digestSecret } from "./security";
import {
  ceremonyArgumentHash,
  ceremonyProofMessage as ceremonyProofBytes,
  type CeremonyArguments,
  type CeremonyOperation,
  type CeremonyProof,
} from "../exomem/ceremony-protocol";

// The contract lives in the shared module the browser also imports; these re-exports keep the
// server's existing import path.
export {
  CODE_KEY_KINDS,
  ceremonyArgumentHash,
  ceremonyArgumentJson,
  type CeremonyArguments,
  type CeremonyOperation,
  type CeremonyProof,
  type CodeKeyInput,
  type CodeKeyKind,
} from "../exomem/ceremony-protocol";

const MAX_LIFETIME_SECONDS = 300;
const MAX_FUTURE_SKEW_SECONDS = 60;

export function ceremonyProofMessage(input: Parameters<typeof ceremonyProofBytes>[0]): Buffer {
  return Buffer.from(ceremonyProofBytes(input));
}

/**
 * What sign-in reads from the keys side. Sign-in keeps no copy of its own: the lock's state, each
 * cell's ceremony public key and the re-key record that names a new cell are the keys side's
 * records. No such records exist in this repository yet, so the default answers "lock off, no
 * ceremony key, no re-key", and every call that needs a proof refuses.
 */
export type KeysSideRecords = {
  /**
   * True when the records come from the keys side itself; false for the fail-closed default.
   * `true` is a contract, not just a flag (add-sign-in-reset decision 1): it means the records
   * are real AND the keys side's lock-on write takes the tenant row `FOR UPDATE`, so a lock-on
   * can never slip between the reset's `lockOn` read and its finish.
   */
  wired: boolean;
  lockOn(tx: ExomemSql, tenantId: string): Promise<boolean>;
  ceremonyPublicKey(tx: ExomemSql, cellId: string): Promise<Uint8Array | null>;
  rekeyNewCell(tx: ExomemSql, tenantId: string): Promise<string | null>;
};

// Fail-closed until the keys side ships its records: do not answer with a copy kept here.
export const NO_KEYS_SIDE_RECORDS: KeysSideRecords = {
  wired: false,
  lockOn: async () => false,
  ceremonyPublicKey: async () => null,
  rekeyNewCell: async () => null,
};

/**
 * The tenant's live cell when that cell is locked, else null, without any row lock. It reads the
 * live cell's own lock record, never the tenant's: a deleted cell keeps its record, and an account
 * whose locked cell is gone is not locked. A deciding caller takes the tenant row lock first.
 * The re-key cutover (task 5.13) must write the new cell's lock record in the transaction that
 * deletes the old cell; otherwise the account reads as unlocked and a sign-in reset opens in the gap.
 */
export async function readLockedLiveCell(tx: ExomemSql, tenantId: string): Promise<string | null> {
  const { rows } = await tx`
    /* exomem:tenant-lock-live-cell */
    SELECT keys.cell_id FROM exomem_tenant_lock_keys AS keys
    WHERE keys.tenant_id = ${tenantId}::uuid
      AND keys.cell_id = exomem_cloud_active_cell_id(${tenantId}::uuid)
      AND keys.first_tenant_locked_statement_at IS NOT NULL
  `;
  return (rows[0]?.cell_id as string | undefined) ?? null;
}

/**
 * `lockOn` for a screen that only shows the state: the same read without the tenant row lock,
 * which a read outside a deciding transaction would take and drop at once, only to queue behind
 * a ceremony.
 */
export async function readTenantLockOn(tx: ExomemSql, tenantId: string): Promise<boolean> {
  return keysSideRecords.wired && (await readLockedLiveCell(tx, tenantId)) !== null;
}

/**
 * The one records provider the sign-in surface runs on (add-sign-in-reset): start, finish and
 * the cancel routes all read this object and never another, so no path can be wired while
 * another is not. Fail-closed until the keys side ships its records; wiring is this one edit.
 */
/**
 * The live records behind the keys side. `EXOMEM_TENANT_LOCK` gates even the wiring bit: with the
 * switch off this is exactly the old fail-closed placeholder, so the sign-in reset's behaviour is
 * byte-for-byte the previous one. The records themselves are small tenant-scoped queries over the
 * 0117 tables; the re-key completion callback stays fail-closed until the move lands in a later PR.
 */
export const keysSideRecords: KeysSideRecords = {
  get wired() {
    return tenantLockEnabled();
  },
  lockOn: async (tx, tenantId) => {
    if (!keysSideRecords.wired) return false;
    await tx`
      /* exomem:tenant-lock-on-lock-tenant */
      SELECT id FROM exomem_tenants WHERE id = ${tenantId}::uuid FOR UPDATE
    `;
    return (await readLockedLiveCell(tx, tenantId)) !== null;
  },
  // Cell ids are globally unique; callers derive the cell through a tenant-scoped lookup first.
  // Only a locked cell's key proves anything: any session can register a key on a cell before
  // its first tenant-locked statement, so that key stands for no factor at all. The re-key
  // (task 5.13) signs completeRekey with the new cell's key, so its cutover must give the new cell
  // its first statement before that proof, or the proof is refused here.
  ceremonyPublicKey: async (tx, cell) => {
    if (!keysSideRecords.wired) throw exomemErrors.ceremonyProofRefused();
    const { rows } = await tx`
      /* exomem:tenant-lock-ceremony-key */
      SELECT ceremony_public_key FROM exomem_tenant_lock_keys
      WHERE cell_id = ${cell} AND ceremony_public_key IS NOT NULL
        AND first_tenant_locked_statement_at IS NOT NULL
    `;
    const key = rows[0]?.ceremony_public_key;
    if (!(key instanceof Uint8Array) || key.length !== 32) return null;
    return Buffer.from(key);
  },
  rekeyNewCell: async (tx, tenantId) => {
    if (!keysSideRecords.wired) return null;
    const { rows } = await tx`
      /* exomem:tenant-lock-rekey-new-cell */
      SELECT rekey_new_cell_id FROM exomem_cloud_cells
      WHERE tenant_id = ${tenantId}::uuid AND desired_state = 'read_only' AND rekey_new_cell_id IS NOT NULL
      LIMIT 1
    `;
    return (rows[0]?.rekey_new_cell_id as string | undefined) ?? null;
  },
};

const CHALLENGE_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE_SHAPE = /^[A-Za-z0-9_-]{86}$/;

/**
 * Steps 1-3 of decision 10 in the call's transaction: the times, the signature against that
 * cell's ceremony key and no other, and the one-use record until `exp`.
 */
export async function verifyCeremonyProof<O extends CeremonyOperation>(
  tx: ExomemSql,
  input: {
    op: O;
    args: CeremonyArguments[O];
    sessionId: string;
    cell: string | null;
    proof: CeremonyProof | null | undefined;
    records: KeysSideRecords;
    now?: Date;
  }
): Promise<void> {
  const { proof, cell } = input;
  if (!proof || !cell) throw exomemErrors.ceremonyProofRefused();
  if (
    !Number.isSafeInteger(proof.iat) ||
    !Number.isSafeInteger(proof.exp) ||
    !CHALLENGE_SHAPE.test(proof.challenge) ||
    !SIGNATURE_SHAPE.test(proof.signature)
  ) {
    throw exomemErrors.ceremonyProofRefused();
  }
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (
    proof.exp <= nowSeconds ||
    proof.iat > nowSeconds + MAX_FUTURE_SKEW_SECONDS ||
    proof.exp > proof.iat + MAX_LIFETIME_SECONDS
  ) {
    throw exomemErrors.ceremonyProofRefused();
  }
  const publicKey = await input.records.ceremonyPublicKey(tx, cell);
  if (!publicKey) throw exomemErrors.ceremonyProofRefused();
  const message = ceremonyProofMessage({
    op: input.op,
    argumentHash: ceremonyArgumentHash(input.op, input.args),
    cell,
    sessionId: input.sessionId,
    challenge: proof.challenge,
    iat: proof.iat,
    exp: proof.exp,
  });
  if (!verifyEd25519(publicKey, message, Buffer.from(proof.signature, "base64url"))) {
    throw exomemErrors.ceremonyProofRefused();
  }
  try {
    await consumeChallengeDigest(
      tx,
      digestSecret(Buffer.from(proof.challenge, "base64url")),
      new Date(proof.exp * 1000)
    );
  } catch {
    throw exomemErrors.ceremonyProofRefused();
  }
}
