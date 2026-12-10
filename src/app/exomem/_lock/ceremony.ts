/**
 * The browser half of decision 10's ceremony proof for the tenant-lock operations. The table, the
 * argument hash and the signed bytes come from the shared contract module the server also imports.
 */

import { signAsync } from "@noble/ed25519";
import {
  ceremonyArgumentHash as sharedArgumentHash,
  ceremonyProofMessage as sharedProofMessage,
  type CeremonyArguments,
  type CeremonyProof,
  type IssuedCeremonyOperation,
  type LockCeremonyOperation,
} from "@/lib/exomem/ceremony-protocol";
import { base64url } from "./lock-format";

export type { LockCeremonyOperation };

/** The lock rows whose one-use challenge the browser picks itself (the table's `chosen` rows). */
export type ChosenLockOperation = Exclude<LockCeremonyOperation, IssuedCeremonyOperation>;

/** SHA-256, lowercase hex, of the RFC 8785 JSON text of the operation's canonical arguments. */
export function ceremonyArgumentHash<O extends LockCeremonyOperation>(
  operation: O,
  args: CeremonyArguments[O]
): string {
  return sharedArgumentHash(operation, args);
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
  return sharedProofMessage({
    op: input.operation,
    argumentHash: input.argumentHash,
    cell: input.cellId,
    sessionId: input.sessionId,
    challenge: input.challenge,
    iat: input.iat,
    exp: input.exp,
  });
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
  return { challenge: input.challenge, iat, exp, signature: base64url(signature) };
}

/** Signs a `chosen` operation over a fresh challenge of 32 random bytes, which the server records once. */
export function signChosenCeremonyProof<O extends ChosenLockOperation>(input: {
  operation: O;
  arguments: CeremonyArguments[O];
  cellId: string;
  sessionId: string;
  ceremonySeed: Uint8Array;
  now?: number;
}): Promise<CeremonyProof> {
  const challenge = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return signCeremonyProof({ ...input, challenge });
}
