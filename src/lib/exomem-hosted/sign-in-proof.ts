/**
 * The production sign-in proof's exemption from the start form's bot check.
 *
 * The proof (e2e/production-sign-in) drives the real start form from an automated browser, which
 * Turnstile asks for a click. A start request skips the Turnstile check only when both hold:
 *
 * - the typed address is one of `EXOMEM_SIGN_IN_PROOF_ADDRESSES` (comma-separated), so the email
 *   it causes still goes only to a test inbox that the operator configured;
 * - the request carries `EXOMEM_SIGN_IN_PROOF_SECRET` in the `x-evermatter-sign-in-proof` header,
 *   compared in constant time.
 *
 * With either setting absent the exemption is off. It skips the bot check only: the per-address,
 * per-network and per-browser start limits and the code-failure limits apply as to anybody.
 *
 * Shape from the hosted-backup test bypass (`HOSTED_BACKUP_TEST_EMAIL_PATTERN` in
 * hosted-backup/auth-middleware.ts): opt-in configuration that is off when unset, one gate, and an
 * audit event at each use. It names exact addresses rather than a pattern and adds the secret, so
 * knowing a test address is not enough to skip the check.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { normalizeAccessEmail } from "./access";

export const SIGN_IN_PROOF_HEADER = "x-evermatter-sign-in-proof";

export type SignInProofSettings = {
  addresses: string | undefined;
  secret: string | undefined;
};

function settingsFromEnv(): SignInProofSettings {
  return {
    addresses: process.env.EXOMEM_SIGN_IN_PROOF_ADDRESSES,
    secret: process.env.EXOMEM_SIGN_IN_PROOF_SECRET,
  };
}

function normalizedOrNull(value: string): string | null {
  try {
    return normalizeAccessEmail(value);
  } catch {
    return null;
  }
}

/** Digests first, so the comparison takes the same time whatever the presented value's length. */
function sameSecret(presented: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

/** True when this start request may skip the Turnstile check (see the module comment). */
export function signInProofExempt(
  input: { email: unknown; presentedSecret: string | null },
  settings: SignInProofSettings = settingsFromEnv()
): boolean {
  const secret = settings.secret?.trim();
  const addresses = (settings.addresses ?? "")
    .split(",")
    .map((address) => normalizedOrNull(address))
    .filter((address): address is string => address !== null);
  if (!secret || addresses.length === 0) return false;
  if (input.presentedSecret === null || !sameSecret(input.presentedSecret, secret)) return false;
  if (typeof input.email !== "string") return false;
  const email = normalizedOrNull(input.email);
  return email !== null && addresses.includes(email);
}
