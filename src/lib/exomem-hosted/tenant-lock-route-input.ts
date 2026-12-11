import { z } from "zod";
import type { CeremonyProof } from "./ceremony-proof";
import { exomemErrors } from "./errors";
import type { LockAppCodes } from "./tenant-lock-totp";

/** A ceremony proof in a request body; the regexes check the base64url field lengths only. */
export const CEREMONY_PROOF_BODY = z.strictObject({
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
});

export function proofField(value: unknown): CeremonyProof {
  const parsed = CEREMONY_PROOF_BODY.safeParse(value);
  if (!parsed.success) throw exomemErrors.invalidRequest();
  return parsed.data;
}

/** An optional authenticator-app code; required by the gate itself when the app is enrolled. */
function totpCodeField(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw exomemErrors.invalidRequest();
  return value;
}

/** The authenticator-app code fields that a lock ceremony's body may carry: a closed set that
 * `LockAppCodes` fixes, listed once so every lock route's allowed body keys stay in step. */
export const LOCK_APP_CODE_KEYS = ["totpCode", "nextTotpCode"] as const;

/** The current app code and, for a locked app, the next one (`lockAppRefusal` decides). */
export function lockAppCodesField(body: Record<string, unknown>): LockAppCodes {
  return {
    totpCode: totpCodeField(body.totpCode),
    nextTotpCode: totpCodeField(body.nextTotpCode),
  };
}

export function cellIdField(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z2-7]{16}$/.test(value)) throw exomemErrors.invalidRequest();
  return value;
}
