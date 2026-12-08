/**
 * Decision 10's ceremony proofs: the keys side's signed replacement for the 15-minute factor
 * check. Sign-in rebuilds the signed message from the call itself, so a proof made for another
 * call, session, argument list or cell fails the signature.
 */

import canonicalize from "canonicalize";
import type { ExomemSql } from "./db";
import { verifyEd25519 } from "./ed25519-verify";
import { exomemErrors } from "./errors";
import { consumeChallengeDigest } from "./sign-in-challenge";
import { tenantLockEnabled } from "./tenant-lock-switch";
import { digestSecret } from "./security";

const PROOF_LABEL = "evermatter/signin/v1/ceremony-proof";
const MAX_LIFETIME_SECONDS = 300;
const MAX_FUTURE_SKEW_SECONDS = 60;

const CEREMONY_OPERATIONS = {
  revokePasskey: "signin/v1/revokePasskey",
  completeRekey: "signin/v1/completeRekey",
  addCodeKey: "signin/v1/addCodeKey",
  revokeCodeKey: "signin/v1/revokeCodeKey",
  replaceCodeKeys: "signin/v1/replaceCodeKeys",
  registerCeremonyKey: "lock/v1/registerCeremonyKey",
  firstTenantLockedStatement: "lock/v1/firstTenantLockedStatement",
  enrolLockWrap: "lock/v1/enrolLockWrap",
  removeLockWrap: "lock/v1/removeLockWrap",
} as const;

export type CeremonyOperation = keyof typeof CEREMONY_OPERATIONS;

/** The kinds `exomem_code_keys.kind` allows (migration 0112): the one typed source in code. */
export const CODE_KEY_KINDS = ["recovery", "contact"] as const;
export type CodeKeyKind = (typeof CODE_KEY_KINDS)[number];

export type CodeKeyInput = { kind: CodeKeyKind; version: number; publicKey: string };

export type CeremonyArguments = {
  revokePasskey: { credentialId: string };
  completeRekey: { keep: readonly string[]; codeKeys: readonly CodeKeyInput[] };
  addCodeKey: CodeKeyInput;
  revokeCodeKey: { codeKeyId: string };
  replaceCodeKeys: { codeKeys: readonly CodeKeyInput[] };
  registerCeremonyKey: { publicKey: string; keyCheckValue: string; rootKeyVersion: number };
  firstTenantLockedStatement: { recipient: string; codeKeys: readonly CodeKeyInput[] };
  enrolLockWrap: {
    method: "prf_passkey" | "password" | "recovery_code" | "contact_code";
    wrap: string;
    credentialId: string | null;
    prfSalt: string | null;
    password: {
      salt: string;
      memoryKiB: number;
      iterations: number;
      parallelism: number;
      checkPublicKey: string;
    } | null;
    codeKey: CodeKeyInput | null;
  };
  removeLockWrap: { wrapId: string };
};

export type CeremonyProof = { challenge: string; iat: number; exp: number; signature: string };

function jcs(value: unknown): string {
  const text = canonicalize(value);
  if (text === undefined) throw exomemErrors.invalidRequest();
  return text;
}

function codeKeyJson(key: CodeKeyInput) {
  return { kind: key.kind, version: key.version, publicKey: key.publicKey.toLowerCase() };
}

function sortedCodeKeys(keys: readonly CodeKeyInput[]) {
  return [...keys].sort((left, right) => left.version - right.version).map(codeKeyJson);
}

/**
 * The argument object each operation hashes. `keep` sorts by UTF-16 code units, JavaScript's
 * default sort and RFC 8785's member order; a locale-aware compare gives another hash.
 */
export function ceremonyArgumentJson<O extends CeremonyOperation>(
  op: O,
  args: CeremonyArguments[O]
): unknown {
  switch (op) {
    case "revokePasskey":
      return { credentialId: (args as CeremonyArguments["revokePasskey"]).credentialId };
    case "completeRekey": {
      const call = args as CeremonyArguments["completeRekey"];
      return { keep: [...new Set(call.keep)].sort(), codeKeys: sortedCodeKeys(call.codeKeys) };
    }
    case "addCodeKey":
      return codeKeyJson(args as CodeKeyInput);
    case "revokeCodeKey":
      return { codeKeyId: (args as CeremonyArguments["revokeCodeKey"]).codeKeyId.toLowerCase() };
    case "replaceCodeKeys":
      return { codeKeys: sortedCodeKeys((args as CeremonyArguments["replaceCodeKeys"]).codeKeys) };
    case "registerCeremonyKey": {
      const call = args as CeremonyArguments["registerCeremonyKey"];
      return {
        publicKey: call.publicKey.toLowerCase(),
        keyCheckValue: call.keyCheckValue.toLowerCase(),
        rootKeyVersion: call.rootKeyVersion,
      };
    }
    case "firstTenantLockedStatement": {
      const call = args as CeremonyArguments["firstTenantLockedStatement"];
      return { recipient: call.recipient, codeKeys: sortedCodeKeys(call.codeKeys) };
    }
    case "enrolLockWrap": {
      const call = args as CeremonyArguments["enrolLockWrap"];
      return {
        method: call.method,
        wrap: call.wrap,
        credentialId: call.credentialId,
        prfSalt: call.prfSalt,
        password: call.password
          ? {
              salt: call.password.salt,
              memoryKiB: call.password.memoryKiB,
              iterations: call.password.iterations,
              parallelism: call.password.parallelism,
              checkPublicKey: call.password.checkPublicKey,
            }
          : null,
        codeKey: call.codeKey ? codeKeyJson(call.codeKey) : null,
      };
    }
    case "removeLockWrap":
      return { wrapId: (args as CeremonyArguments["removeLockWrap"]).wrapId.toLowerCase() };
  }
  throw exomemErrors.invalidRequest();
}

export function ceremonyArgumentHash<O extends CeremonyOperation>(
  op: O,
  args: CeremonyArguments[O]
): string {
  return digestSecret(jcs(ceremonyArgumentJson(op, args))).toString("hex");
}

export function ceremonyProofMessage(input: {
  op: CeremonyOperation;
  argumentHash: string;
  cell: string;
  sessionId: string;
  challenge: string;
  iat: number;
  exp: number;
}): Buffer {
  const body = jcs({
    v: 1,
    op: CEREMONY_OPERATIONS[input.op],
    cell: input.cell,
    session: input.sessionId.toLowerCase(),
    args: input.argumentHash,
    challenge: input.challenge,
    iat: input.iat,
    exp: input.exp,
  });
  return Buffer.concat([
    Buffer.from(PROOF_LABEL, "ascii"),
    Buffer.from([0]),
    Buffer.from(body, "utf8"),
  ]);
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
    const { rows } = await tx`
      /* exomem:tenant-lock-on */
      SELECT 1 AS present FROM exomem_tenant_lock_keys
      WHERE tenant_id = ${tenantId}::uuid AND first_tenant_locked_statement_at IS NOT NULL
      LIMIT 1
    `;
    return rows.length === 1;
  },
  // Cell ids are globally unique; callers derive the cell through a tenant-scoped lookup first.
  ceremonyPublicKey: async (tx, cell) => {
    if (!keysSideRecords.wired) throw exomemErrors.ceremonyProofRefused();
    const { rows } = await tx`
      /* exomem:tenant-lock-ceremony-key */
      SELECT ceremony_public_key FROM exomem_tenant_lock_keys
      WHERE cell_id = ${cell} AND ceremony_public_key IS NOT NULL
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
