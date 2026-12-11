/** The tenant-lock authenticator-app gate: enrolled means required, and locked asks for a pair. */

import {
  acceptAppCode,
  acceptConsecutiveAppCodes,
  clearAppLock,
  lockAfterMisses,
  tryAppCodeInOpenTransaction,
} from "./authenticator-app";
import { withExomemTransaction, type ExomemSql } from "./db";
import { ExomemHostedError, exomemErrors } from "./errors";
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
 * the app is locked already, and a guess's hit chance is the square of one code's. Its caller
 * runs the ceremony in `withLockCeremonyTransaction`.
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
    let outcome: "matched" | "missed" | "lock_due";
    try {
      outcome = await tryAppCodeInOpenTransaction(tenantId, () =>
        acceptAppCode(tx, { tenantId, code, ring })
      );
    } catch (error) {
      // An app locked since the account read: the pair is what the owner must send now.
      if (error instanceof ExomemHostedError && error.code === "AUTHENTICATOR_LOCKED") {
        return exomemErrors.authenticatorPairRequired();
      }
      throw error;
    }
    if (outcome === "matched") return null;
    // The miss that reached the limit locks the app once the ceremony's transaction has ended.
    return outcome === "lock_due"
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

/**
 * Locks the app after a lock ceremony's transaction has ended, when its `lockAppRefusal` refused a
 * miss that reached the limit. The lock waits until then because it needs the app's and the
 * tenant's rows, which the ceremony's transaction holds.
 */
export async function settleLockAppRefusal(tenantId: string, refusal: unknown): Promise<void> {
  // Only a pair refusal can follow a miss at the limit; the lock itself rechecks the count.
  if (refusal instanceof ExomemHostedError && refusal.code === "AUTHENTICATOR_PAIR_REQUIRED") {
    await lockAfterMisses(tenantId);
  }
}

/** A lock ceremony's transaction, which may call `lockAppRefusal`: its refusal is settled after it. */
export async function withLockCeremonyTransaction<T>(
  tenantId: string,
  callback: (tx: ExomemSql) => Promise<T>
): Promise<T> {
  try {
    return await withExomemTransaction(callback);
  } catch (error) {
    await settleLockAppRefusal(tenantId, error);
    throw error;
  }
}
