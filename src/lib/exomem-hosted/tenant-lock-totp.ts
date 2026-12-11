/** The tenant-lock authenticator-app gate: enrolled means required, and locked asks for a pair. */

import {
  acceptConsecutiveAppCodes,
  clearAppLock,
  tryAppCodeInTransaction,
} from "./authenticator-app";
import type { ExomemSql } from "./db";
import { exomemErrors, type ExomemHostedError } from "./errors";
import type { FactorAccount } from "./sign-in-factor-state";
import { totpSeedKeyRing } from "./sign-in-factor-settings";

/** The app codes a lock ceremony's request carries: the current one, and the next one too while
 * the app is locked. */
export type LockAppCodes = { totpCode?: string | null; nextTotpCode?: string | null };

/**
 * Checks the app codes for one lock ceremony, in the ceremony's transaction, and returns the
 * refusal to answer, or null when the check passes. No confirmed app means the deployment's
 * optional factor is absent. An unlocked app needs its current code. A locked app needs two
 * consecutive codes, whose pass also lifts the lock: skipping a locked app would let a thief
 * remove the gate by burning its misses, and refusing it outright would leave an owner whose app
 * a thief locked no way to unlock. As on the reset's cancel page, a pair's miss counts no try:
 * the app is locked already, and a guess's hit chance is the square of one code's.
 *
 * The caller holds the tenant row and must commit its transaction on a refusal — return it, then
 * throw once the transaction has ended — so the try counted here, and the lock a miss at the
 * limit takes, are never rolled back.
 */
export async function lockAppRefusal(
  tx: ExomemSql,
  account: FactorAccount,
  codes: LockAppCodes
): Promise<ExomemHostedError | null> {
  if (!account.app?.confirmed) return null;
  const { tenantId } = account;
  const ring = totpSeedKeyRing();
  const code = typeof codes.totpCode === "string" ? codes.totpCode : "";
  if (!account.app.locked) {
    if (code.length === 0) return exomemErrors.factorRefused();
    const outcome = await tryAppCodeInTransaction(tx, { tenantId, code, ring });
    if (outcome === "matched") return null;
    // A miss that reached the limit locked the app: the pair is what the owner must send now.
    return outcome === "locked"
      ? exomemErrors.authenticatorPairRequired()
      : exomemErrors.factorRefused();
  }
  const nextCode = typeof codes.nextTotpCode === "string" ? codes.nextTotpCode : "";
  if (code.length === 0 || nextCode.length === 0) return exomemErrors.authenticatorPairRequired();
  const passed = await acceptConsecutiveAppCodes(tx, {
    tenantId,
    code,
    nextCode,
    ring,
    whenLocked: true,
  });
  if (!passed) return exomemErrors.authenticatorPairRequired();
  await clearAppLock(tx, tenantId);
  return null;
}
