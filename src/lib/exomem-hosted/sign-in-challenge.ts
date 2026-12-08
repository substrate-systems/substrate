/**
 * Decision 4's self-contained ceremony challenges. A challenge is 58 bytes: a format version, a
 * purpose, an expiry in Unix seconds (8 bytes big-endian), a 16-byte nonce and an HMAC-SHA256 tag
 * over those fields and the purpose's binding. The browser returns it inside `clientDataJSON`, so
 * nothing stores an open ceremony; a used one is recorded once in `exomem_sign_in_used_challenges`.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ExomemSql } from "./db";
import { exomemErrors } from "./errors";
import { controlPlaneKeyFromEnv, digestSecret } from "./security";

const FORMAT_VERSION = 1;
const HEADER_BYTES = 1 + 1 + 8 + 16;
const TAG_BYTES = 32;
const CEREMONY_CHALLENGE_BYTES = HEADER_BYTES + TAG_BYTES;
const KEY_LABEL = "evermatter/signin/v1/challenge-key";

/** Each purpose's wire byte and lifetime: a sign-in binds nothing and waits for autofill. */
const CEREMONY_PURPOSES = {
  sign_in: { byte: 1, lifetimeSeconds: 60 * 60 },
  second_step: { byte: 2, lifetimeSeconds: 5 * 60 },
  registration: { byte: 3, lifetimeSeconds: 5 * 60 },
  factor_check: { byte: 4, lifetimeSeconds: 5 * 60 },
  reset_cancel: { byte: 5, lifetimeSeconds: 5 * 60 },
  lock_unlock: { byte: 6, lifetimeSeconds: 5 * 60 },
} as const;

export type CeremonyPurpose = keyof typeof CEREMONY_PURPOSES;

function challengeKey(key: Buffer): Buffer {
  return createHmac("sha256", key).update(KEY_LABEL, "utf8").digest();
}

/** What the tag binds: nothing for a sign-in, the pending row or the session for the others. */
function bindingBytes(purpose: CeremonyPurpose, binding: string | null): Buffer {
  if (purpose === "sign_in") return Buffer.alloc(0);
  if (!binding) throw exomemErrors.invalidRequest();
  return Buffer.from(binding, "utf8");
}

function tagFor(
  header: Buffer,
  purpose: CeremonyPurpose,
  binding: string | null,
  key: Buffer
): Buffer {
  return createHmac("sha256", challengeKey(key))
    .update(header)
    .update(bindingBytes(purpose, binding))
    .digest();
}

export function mintCeremonyChallenge(
  purpose: CeremonyPurpose,
  binding: string | null,
  options: { now?: Date; key?: Buffer; nonce?: Buffer } = {}
): { challenge: string; expiresAt: Date } {
  const now = options.now ?? new Date();
  const expirySeconds =
    Math.floor(now.getTime() / 1000) + CEREMONY_PURPOSES[purpose].lifetimeSeconds;
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(FORMAT_VERSION, 0);
  header.writeUInt8(CEREMONY_PURPOSES[purpose].byte, 1);
  header.writeBigUInt64BE(BigInt(expirySeconds), 2);
  (options.nonce ?? randomBytes(16)).copy(header, 10, 0, 16);
  const tag = tagFor(header, purpose, binding, options.key ?? controlPlaneKeyFromEnv());
  return {
    challenge: Buffer.concat([header, tag]).toString("base64url"),
    expiresAt: new Date(expirySeconds * 1000),
  };
}

export type CheckedChallenge = { digest: Buffer; expiresAt: Date };

/**
 * Checks the tag against the binding the route expects, then the expiry. A forged or foreign
 * challenge refuses as the factor; an expired one asks the page for new options.
 */
export function checkCeremonyChallenge(
  challenge: string,
  purpose: CeremonyPurpose,
  binding: string | null,
  options: { now?: Date; key?: Buffer } = {}
): CheckedChallenge {
  const bytes = Buffer.from(challenge, "base64url");
  if (bytes.length !== CEREMONY_CHALLENGE_BYTES || bytes.toString("base64url") !== challenge) {
    throw exomemErrors.factorRefused();
  }
  const header = bytes.subarray(0, HEADER_BYTES);
  if (
    header.readUInt8(0) !== FORMAT_VERSION ||
    header.readUInt8(1) !== CEREMONY_PURPOSES[purpose].byte
  ) {
    throw exomemErrors.factorRefused();
  }
  const expected = tagFor(header, purpose, binding, options.key ?? controlPlaneKeyFromEnv());
  if (!timingSafeEqual(expected, bytes.subarray(HEADER_BYTES))) throw exomemErrors.factorRefused();
  const expirySeconds = Number(header.readBigUInt64BE(2));
  const now = options.now ?? new Date();
  if (expirySeconds * 1000 <= now.getTime()) throw exomemErrors.ceremonyExpired();
  return { digest: digestSecret(bytes), expiresAt: new Date(expirySeconds * 1000) };
}

/**
 * Records a challenge or proof digest as used, in the verifying transaction. A second use
 * conflicts on the primary key and refuses, so each works once even under concurrency.
 */
export async function consumeChallengeDigest(
  tx: ExomemSql,
  digest: Buffer,
  expiresAt: Date
): Promise<void> {
  const inserted = await tx`
    /* exomem:sign-in-consume-challenge */
    INSERT INTO exomem_sign_in_used_challenges (challenge_digest, expires_at)
    VALUES (${digest}, ${expiresAt})
    ON CONFLICT (challenge_digest) DO NOTHING
    RETURNING challenge_digest
  `;
  if (inserted.rows.length !== 1) throw exomemErrors.factorRefused();
}
