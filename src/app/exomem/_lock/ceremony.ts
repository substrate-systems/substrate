/**
 * The browser half of decision 10's ceremony proof for the four tenant-lock operations. This file
 * deliberately mirrors `ceremony-proof.ts` rather than importing it: that module is server-only.
 */

import { signAsync } from "@noble/ed25519";
import { sha256 } from "@noble/hashes/sha2.js";
import canonicalize from "canonicalize";
import type {
  CeremonyArguments,
  CeremonyProof,
  CodeKeyInput,
} from "@/lib/exomem-hosted/ceremony-proof";

export type LockCeremonyOperation =
  | "registerCeremonyKey"
  | "firstTenantLockedStatement"
  | "enrolLockWrap"
  | "removeLockWrap";

const PROOF_LABEL = "evermatter/signin/v1/ceremony-proof";
const OPERATIONS: Record<LockCeremonyOperation, string> = {
  registerCeremonyKey: "lock/v1/registerCeremonyKey",
  firstTenantLockedStatement: "lock/v1/firstTenantLockedStatement",
  enrolLockWrap: "lock/v1/enrolLockWrap",
  removeLockWrap: "lock/v1/removeLockWrap",
};

const encoder = new TextEncoder();

function jcs(value: unknown): string {
  const text = canonicalize(value);
  if (text === undefined) throw new Error("ceremony arguments are not JSON");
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

/** The exact argument object whose JCS text the operation hash commits to. */
export function ceremonyArgumentJson<O extends LockCeremonyOperation>(
  operation: O,
  args: CeremonyArguments[O]
): unknown {
  switch (operation) {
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
}

/** SHA-256, lowercase hex, of the RFC 8785 JSON text of the operation's canonical arguments. */
export function ceremonyArgumentHash<O extends LockCeremonyOperation>(
  operation: O,
  args: CeremonyArguments[O]
): string {
  return bytesHex(sha256(encoder.encode(jcs(ceremonyArgumentJson(operation, args)))));
}

/** The exact bytes an Ed25519 ceremony proof signs. */
export function ceremonyProofMessage(input: {
  operation: LockCeremonyOperation;
  argumentHash: string;
  cellId: string;
  sessionId: string;
  challenge: string;
  iat: number;
  exp: number;
}): Uint8Array<ArrayBuffer> {
  const body = jcs({
    v: 1,
    op: OPERATIONS[input.operation],
    cell: input.cellId,
    session: input.sessionId.toLowerCase(),
    args: input.argumentHash,
    challenge: input.challenge,
    iat: input.iat,
    exp: input.exp,
  });
  const label = encoder.encode(PROOF_LABEL);
  const message = encoder.encode(body);
  const out = new Uint8Array(label.length + 1 + message.length);
  out.set(label, 0);
  out[label.length] = 0;
  out.set(message, label.length + 1);
  return out;
}

/** Signs a fresh proof with the cell's ceremony seed; it is valid for the protocol's 300 seconds. */
export async function signCeremonyProof<O extends LockCeremonyOperation>(input: {
  operation: O;
  arguments: CeremonyArguments[O];
  cellId: string;
  sessionId: string;
  challenge: string;
  ceremonySeed: Uint8Array;
  now?: number;
}): Promise<CeremonyProof> {
  const iat = input.now ?? Math.floor(Date.now() / 1000);
  const exp = iat + 300;
  const message = ceremonyProofMessage({
    operation: input.operation,
    argumentHash: ceremonyArgumentHash(input.operation, input.arguments),
    cellId: input.cellId,
    sessionId: input.sessionId,
    challenge: input.challenge,
    iat,
    exp,
  });
  const signature = await signAsync(message, input.ceremonySeed);
  let binary = "";
  for (const byte of signature) binary += String.fromCharCode(byte);
  return {
    challenge: input.challenge,
    iat,
    exp,
    signature: btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
  };
}
