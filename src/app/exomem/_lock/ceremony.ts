/**
 * The browser half of decision 10's ceremony proof: the tenant-lock operations and the sign-in
 * changes Home gates under the lock. The table, the argument hash and the signed bytes come from
 * the shared contract module the server also imports.
 */

import { signAsync } from "@noble/ed25519";
import {
  ceremonyArgumentHash as sharedArgumentHash,
  ceremonyProofMessage as sharedProofMessage,
  type CeremonyArguments,
  type CeremonyOperation,
  type CeremonyProof,
  type IssuedCeremonyOperation,
  type LockCeremonyOperation,
} from "@/lib/exomem/ceremony-protocol";
import type { LockStatus } from "./lock-api";
import { base64url } from "./lock-format";

export type { LockCeremonyOperation };

/** The lock rows whose one-use challenge the browser picks itself (the table's `chosen` rows). */
export type ChosenLockOperation = Exclude<LockCeremonyOperation, IssuedCeremonyOperation>;

/** Every row whose challenge the browser picks: the lock's and the sign-in factor removals'. */
type ChosenCeremonyOperation = Exclude<CeremonyOperation, IssuedCeremonyOperation>;

/** SHA-256, lowercase hex, of the RFC 8785 JSON text of the operation's canonical arguments. */
export function ceremonyArgumentHash<O extends CeremonyOperation>(
  operation: O,
  args: CeremonyArguments[O]
): string {
  return sharedArgumentHash(operation, args);
}

/** The exact bytes an Ed25519 ceremony proof signs. */
export function ceremonyProofMessage(input: {
  operation: CeremonyOperation;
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

/**
 * Signs a fresh proof with the cell's ceremony seed; it is valid for the protocol's 300 seconds.
 * `now` is the issue time in the server's seconds: pass `serverSeconds(status)`, never the device
 * clock, which the server refuses when it runs over 60 seconds fast.
 */
export async function signCeremonyProof<O extends CeremonyOperation>(input: {
  operation: O;
  arguments: CeremonyArguments[O];
  cellId: string;
  sessionId: string;
  challenge: string;
  ceremonySeed: Uint8Array;
  now: number;
}): Promise<CeremonyProof> {
  const iat = input.now;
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

/**
 * The server's clock now, in whole seconds: its time in the lock status plus the time that passed
 * here since the status arrived. The server refuses a proof issued over 60 seconds ahead of its
 * own clock, so a device that runs fast must not sign on its raw clock.
 */
export function serverSeconds(clock: Pick<LockStatus, "serverNow" | "readAt">): number {
  // Elapsed on Date.now, not performance.now: the monotonic clock can stop while a device sleeps,
  // and a dialog left open overnight would then sign a long-expired issue time.
  return Math.floor((Date.parse(clock.serverNow) + Date.now() - clock.readAt) / 1000);
}

/** Signs a `chosen` operation over a fresh challenge of 32 random bytes, which the server records once. */
export function signChosenCeremonyProof<O extends ChosenCeremonyOperation>(input: {
  operation: O;
  arguments: CeremonyArguments[O];
  cellId: string;
  sessionId: string;
  ceremonySeed: Uint8Array;
  clock: Pick<LockStatus, "serverNow" | "readAt">;
}): Promise<CeremonyProof> {
  const { clock, ...signed } = input;
  const challenge = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return signCeremonyProof({ ...signed, challenge, now: serverSeconds(clock) });
}
