/**
 * Decision 5's authenticator-app primitives: a 160-bit secret (SHA-1, six digits, 30-second steps,
 * what common apps read), its envelope under the dedicated seed key ring, and the step check.
 * Replay protection, budgets and the lock live in the store (`sign-in-factor-store.ts`), which
 * accepts a step only above the last accepted one through one conditional update.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Secret, TOTP } from "otpauth";
import { exomemErrors } from "./errors";
import { totpSeedKeyRing, type TotpSeedKeyRing } from "./sign-in-factor-settings";

const TOTP_SECRET_BYTES = 20;
const TOTP_DIGITS = 6;
const TOTP_PERIOD_SECONDS = 30;
const TOTP_ISSUER = "Evermatter";
const AAD_LABEL = "evermatter/signin/v1/totp-secret";

export type TotpEnvelope = { v: 1; kid: string; iv: string; ct: string; tag: string };

function aad(tenantId: string, authenticatorId: string): Buffer {
  return Buffer.from(`${AAD_LABEL}\0${tenantId.toLowerCase()}\0${authenticatorId.toLowerCase()}`, "utf8");
}

export function mintTotpSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

/** Encrypts the secret under the ring's current key, bound to its tenant and authenticator. */
export function sealTotpSecret(
  secret: Buffer,
  ids: { tenantId: string; authenticatorId: string },
  ring: TotpSeedKeyRing = totpSeedKeyRing()
): TotpEnvelope {
  const key = ring.keys.get(ring.currentId)!;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(aad(ids.tenantId, ids.authenticatorId));
  const ct = Buffer.concat([cipher.update(secret), cipher.final()]);
  return {
    v: 1,
    kid: ring.currentId,
    iv: iv.toString("base64url"),
    ct: ct.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
  };
}

export function openTotpSecret(
  envelope: unknown,
  ids: { tenantId: string; authenticatorId: string },
  ring: TotpSeedKeyRing = totpSeedKeyRing()
): Buffer {
  try {
    const sealed = envelope as TotpEnvelope;
    const key = sealed?.v === 1 ? ring.keys.get(sealed.kid) : undefined;
    if (!key) throw new Error("unknown key");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64url"), { authTagLength: 16 });
    decipher.setAAD(aad(ids.tenantId, ids.authenticatorId));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(sealed.ct, "base64url")), decipher.final()]);
  } catch {
    throw exomemErrors.encryptedSecretInvalid();
  }
}

/** The `otpauth://` URI that Home shows as a QR code, and the secret as text. */
export function totpEnrolmentUri(secret: Buffer, accountLabel: string): { uri: string; secretText: string } {
  const totp = new TOTP({
    issuer: TOTP_ISSUER,
    label: accountLabel,
    secret: new Secret({ buffer: Uint8Array.from(secret).buffer }),
    algorithm: "SHA1",
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
  });
  return { uri: totp.toString(), secretText: totp.secret.base32 };
}

/**
 * The time step that a code matches among T-1, T and T+1 and above `afterStep`, or null. The
 * caller still commits the step with its conditional update, which is what stops a replay.
 */
export function matchingTotpStep(input: {
  secret: Buffer;
  code: string;
  afterStep: number | null;
  now?: Date;
  digits?: number;
}): number | null {
  const digits = input.digits ?? TOTP_DIGITS;
  if (input.code.length !== digits || !/^[0-9]+$/.test(input.code)) return null;
  const timestamp = (input.now ?? new Date()).getTime();
  const secret = new Secret({ buffer: Uint8Array.from(input.secret).buffer });
  const delta = TOTP.validate({
    token: input.code,
    secret,
    algorithm: "SHA1",
    digits,
    period: TOTP_PERIOD_SECONDS,
    timestamp,
    window: 1,
    afterCounter: input.afterStep ?? undefined,
  });
  if (delta === null) return null;
  return TOTP.counter({ period: TOTP_PERIOD_SECONDS, timestamp }) + delta;
}

/**
 * Whether `code` is the app's code at exactly `step` — no window. The reset's cancel page asks
 * for two consecutive codes, and this checks the one after the step the first code matched.
 */
export function consecutiveTotpCodeMatches(secret: Buffer, code: string, step: number, digits = TOTP_DIGITS): boolean {
  if (code.length !== digits || !/^[0-9]+$/.test(code)) return false;
  const expected = TOTP.generate({
    secret: new Secret({ buffer: Uint8Array.from(secret).buffer }),
    algorithm: "SHA1",
    digits,
    period: TOTP_PERIOD_SECONDS,
    timestamp: step * TOTP_PERIOD_SECONDS * 1000,
  });
  return code === expected;
}
