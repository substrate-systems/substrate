/**
 * The tenant-lock unlock password in the browser. One Argon2id run gives the input of the password
 * wrap key and of the password check key pair; the platform gets the wrap, the salt, the parameters
 * and the check public key at enrolment, and one challenge signature per unlock. The password, the
 * Argon2id output and the check seed never leave the page.
 *
 * Argon2id is `@noble/hashes` (already a dependency, pure JS, audited); the strength estimate is
 * `@zxcvbn-ts`, the maintained zxcvbn port.
 */

import { getPublicKeyAsync, signAsync } from "@noble/ed25519";
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { ZxcvbnFactory } from "@zxcvbn-ts/core";
import * as zxcvbnCommon from "@zxcvbn-ts/language-common";
import * as zxcvbnEn from "@zxcvbn-ts/language-en";
import { passwordCheckMessage } from "@/lib/exomem-hosted/lock-formats";
import {
  base64url,
  fromBase64url,
  openCheckedWrap,
  passwordCheckSeed,
  sealWrap,
} from "./lock-format";

export type Argon2Parameters = { memoryKiB: number; iterations: number; parallelism: number };

/** RFC 9106's second recommended option, the version 1 enrolment value. */
export const ARGON2_V1: Argon2Parameters = { memoryKiB: 65_536, iterations: 3, parallelism: 4 };
const SALT_BYTES = 16;

/** Stored parameters the client accepts, each field on its own; anything else is refused before deriving. */
export function argon2ParametersAccepted(params: Argon2Parameters, salt: Uint8Array): boolean {
  const within = (value: number, low: number, high: number) =>
    Number.isInteger(value) && value >= low && value <= high;
  return (
    within(params.memoryKiB, 65_536, 262_144) &&
    within(params.iterations, 3, 8) &&
    within(params.parallelism, 4, 8) &&
    salt.length === SALT_BYTES
  );
}

/** NFKC, UTF-8, never trimmed. */
function passwordBytes(password: string): Uint8Array {
  return new TextEncoder().encode(password.normalize("NFKC"));
}

/** The 32-byte Argon2id output (version 0x13, no secret, no associated data). */
export async function passwordArgon2(
  password: string,
  salt: Uint8Array,
  params: Argon2Parameters,
  onProgress?: (fraction: number) => void
): Promise<Uint8Array> {
  if (!argon2ParametersAccepted(params, salt))
    throw new Error("tenant-lock password parameters refused");
  return argon2idAsync(passwordBytes(password), salt, {
    m: params.memoryKiB,
    t: params.iterations,
    p: params.parallelism,
    version: 0x13,
    dkLen: 32,
    asyncTick: 25,
    onProgress,
  });
}

export type PasswordEnrolment = {
  wrap: string;
  salt: string;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  checkPublicKey: string;
};

/** Wraps the root under a new password: the `password` member of an enrolLockWrap call. */
export async function enrolPassword(input: {
  password: string;
  root: Uint8Array;
  cellId: string;
  version: number;
  params?: Argon2Parameters;
  salt?: Uint8Array;
}): Promise<PasswordEnrolment> {
  const params = input.params ?? ARGON2_V1;
  const salt = input.salt ?? crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const output = await passwordArgon2(input.password, salt, params);
  const wrap = await sealWrap({
    purpose: "password",
    ikm: output,
    root: input.root,
    cellId: input.cellId,
    version: input.version,
  });
  const checkPublicKey = await getPublicKeyAsync(
    passwordCheckSeed(output, input.cellId, input.version)
  );
  output.fill(0);
  return {
    wrap: base64url(wrap),
    salt: base64url(salt),
    ...params,
    checkPublicKey: base64url(checkPublicKey),
  };
}

/**
 * One password unlock. `sign` answers the platform's one-use challenge; `open` unwraps the wrap the
 * platform serves after a valid signature and checks the key-check value. Returns null when the
 * stored parameters are refused, before any derivation.
 */
export async function preparePasswordUnlock(input: {
  password: string;
  cellId: string;
  version: number;
  challenge: { challenge: string; salt: string } & Argon2Parameters;
}): Promise<{
  signature: string;
  open: (served: { wrap: string; keyCheckValue: string }) => Promise<Uint8Array | null>;
} | null> {
  const salt = fromBase64url(input.challenge.salt);
  const params = {
    memoryKiB: input.challenge.memoryKiB,
    iterations: input.challenge.iterations,
    parallelism: input.challenge.parallelism,
  };
  if (!argon2ParametersAccepted(params, salt)) return null;
  const challenge = fromBase64url(input.challenge.challenge);
  if (challenge.length !== 32) return null;
  const output = await passwordArgon2(input.password, salt, params);
  const signature = await signAsync(
    passwordCheckMessage(challenge, input.cellId),
    passwordCheckSeed(output, input.cellId, input.version)
  );
  return {
    signature: base64url(signature),
    open: async (served) => {
      const root = await openCheckedWrap({
        purpose: "password",
        ikm: output,
        wrap: fromBase64url(served.wrap),
        cellId: input.cellId,
        version: input.version,
        keyCheckValue: fromBase64url(served.keyCheckValue),
      });
      output.fill(0);
      return root;
    },
  };
}

let estimator: ZxcvbnFactory | null = null;

/** Whether a password meets the configured floor of estimated guesses, with the estimator's warning. */
export function passwordStrength(
  password: string,
  floorGuesses: number,
  userInputs: string[] = []
): { acceptable: boolean; guessesLog10: number; warning: string | null } {
  estimator ??= new ZxcvbnFactory({
    translations: zxcvbnEn.translations,
    graphs: zxcvbnCommon.adjacencyGraphs,
    dictionary: { ...zxcvbnCommon.dictionary, ...zxcvbnEn.dictionary },
  });
  const result = estimator.check(password.normalize("NFKC"), userInputs);
  return {
    acceptable: result.guesses >= floorGuesses,
    guessesLog10: result.guessesLog10,
    warning: result.feedback.warning ?? null,
  };
}
