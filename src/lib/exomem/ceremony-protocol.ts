/**
 * Decision 10's ceremony proof contract, imported by the server and the browser alike: the
 * operation table, each operation's canonical argument object, the argument hash and the exact
 * bytes an Ed25519 proof signs. It holds no secret and touches no database, so both sides run the
 * same code and cannot drift.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import canonicalize from "canonicalize";
import { exomemErrors } from "../exomem-hosted/errors";

const CEREMONY_PROOF_LABEL = "evermatter/signin/v1/ceremony-proof";

/**
 * `challenge` names who mints the proof's one-use challenge. `issued`: the lock challenge route
 * mints it and binds the arguments before issue (the four set-up operations). `chosen`: the client
 * picks 32 random bytes and the platform accepts their digest once (`verifyCeremonyProof`).
 * `factorCheck` names the sign-in factor check that stands in for the proof while the lock is off;
 * null means the operation always needs its proof.
 */
export const CEREMONY_OPERATIONS = {
  revokePasskey: {
    label: "signin/v1/revokePasskey",
    challenge: "chosen",
    factorCheck: "remove_factor",
  },
  removeApp: { label: "signin/v1/removeApp", challenge: "chosen", factorCheck: "remove_factor" },
  addApp: { label: "signin/v1/addApp", challenge: "chosen", factorCheck: "add_factor" },
  completeRekey: { label: "signin/v1/completeRekey", challenge: "chosen", factorCheck: null },
  addCodeKey: { label: "signin/v1/addCodeKey", challenge: "chosen", factorCheck: "code_key" },
  revokeCodeKey: { label: "signin/v1/revokeCodeKey", challenge: "chosen", factorCheck: "code_key" },
  replaceCodeKeys: {
    label: "signin/v1/replaceCodeKeys",
    challenge: "chosen",
    factorCheck: "code_key",
  },
  registerCeremonyKey: {
    label: "lock/v1/registerCeremonyKey",
    challenge: "issued",
    factorCheck: null,
  },
  firstTenantLockedStatement: {
    label: "lock/v1/firstTenantLockedStatement",
    challenge: "issued",
    factorCheck: null,
  },
  enrolLockWrap: { label: "lock/v1/enrolLockWrap", challenge: "issued", factorCheck: null },
  removeLockWrap: { label: "lock/v1/removeLockWrap", challenge: "issued", factorCheck: null },
  exportLockedCell: { label: "lock/v1/exportLockedCell", challenge: "chosen", factorCheck: null },
  deleteLockedCell: { label: "lock/v1/deleteLockedCell", challenge: "chosen", factorCheck: null },
  cancelLockWait: { label: "lock/v1/cancelLockWait", challenge: "chosen", factorCheck: null },
} as const;

export type CeremonyOperation = keyof typeof CEREMONY_OPERATIONS;

/** The tenant-lock operations: every `lock/v1/` row of the table. */
export type LockCeremonyOperation = {
  [O in CeremonyOperation]: (typeof CEREMONY_OPERATIONS)[O]["label"] extends `lock/v1/${string}`
    ? O
    : never;
}[CeremonyOperation];

/** The operations whose challenge the lock challenge route issues. */
export type IssuedCeremonyOperation = {
  [O in CeremonyOperation]: (typeof CEREMONY_OPERATIONS)[O]["challenge"] extends "issued"
    ? O
    : never;
}[CeremonyOperation];

export function isIssuedCeremonyOperation(value: unknown): value is IssuedCeremonyOperation {
  return (
    typeof value === "string" &&
    Object.hasOwn(CEREMONY_OPERATIONS, value) &&
    CEREMONY_OPERATIONS[value as CeremonyOperation].challenge === "issued"
  );
}

/** The kinds `exomem_code_keys.kind` allows (migration 0112): the one typed source in code. */
export const CODE_KEY_KINDS = ["recovery", "contact"] as const;
export type CodeKeyKind = (typeof CODE_KEY_KINDS)[number];

export type CodeKeyInput = { kind: CodeKeyKind; version: number; publicKey: string };

export type CeremonyArguments = {
  revokePasskey: { credentialId: string };
  removeApp: { appId: string };
  addApp: { authenticatorId: string };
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
  exportLockedCell: {
    exportId: string;
    recipient: string | null;
    supersedesExportId: string | null;
  };
  deleteLockedCell: Record<string, never>;
  cancelLockWait: Record<string, never>;
};

export type CeremonyProof = { challenge: string; iat: number; exp: number; signature: string };

const encoder = new TextEncoder();

function jcs(value: unknown): string {
  const text = canonicalize(value);
  if (text === undefined) throw exomemErrors.invalidRequest();
  return text;
}

function bytesHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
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
    case "removeApp":
      return { appId: (args as CeremonyArguments["removeApp"]).appId.toLowerCase() };
    case "addApp":
      return {
        authenticatorId: (args as CeremonyArguments["addApp"]).authenticatorId.toLowerCase(),
      };
    case "removeLockWrap":
      return { wrapId: (args as CeremonyArguments["removeLockWrap"]).wrapId.toLowerCase() };
    case "exportLockedCell": {
      const call = args as CeremonyArguments["exportLockedCell"];
      return {
        exportId: call.exportId.toLowerCase(),
        recipient: call.recipient,
        supersedesExportId: call.supersedesExportId?.toLowerCase() ?? null,
      };
    }
    case "deleteLockedCell":
    case "cancelLockWait":
      return {};
  }
  throw exomemErrors.invalidRequest();
}

/** SHA-256, lowercase hex, of the RFC 8785 JSON text of the operation's canonical arguments. */
export function ceremonyArgumentHash<O extends CeremonyOperation>(
  op: O,
  args: CeremonyArguments[O]
): string {
  return bytesHex(sha256(encoder.encode(jcs(ceremonyArgumentJson(op, args)))));
}

/** The exact bytes an Ed25519 ceremony proof signs: label, one zero byte, then the JCS payload. */
export function ceremonyProofMessage(input: {
  op: CeremonyOperation;
  argumentHash: string;
  cell: string;
  sessionId: string;
  challenge: string;
  iat: number;
  exp: number;
}): Uint8Array<ArrayBuffer> {
  const body = jcs({
    v: 1,
    op: CEREMONY_OPERATIONS[input.op].label,
    cell: input.cell,
    session: input.sessionId.toLowerCase(),
    args: input.argumentHash,
    challenge: input.challenge,
    iat: input.iat,
    exp: input.exp,
  });
  const label = encoder.encode(CEREMONY_PROOF_LABEL);
  const message = encoder.encode(body);
  const out = new Uint8Array(label.length + 1 + message.length);
  out.set(label, 0);
  out[label.length] = 0;
  out.set(message, label.length + 1);
  return out;
}
