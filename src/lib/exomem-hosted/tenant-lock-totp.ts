/** The tenant-lock authenticator-app gate: enrolled means required, and locked asks for a pair. */

import {
  acceptConsecutiveAppCodes,
  clearAppLock,
  tryAppCodeInTransaction,
} from "./authenticator-app";
import type { ExomemSql } from "./db";
import { exomemErrors, type ExomemHostedError } from "./errors";
import { EXOMEM_RATE_LIMITS, giveBackExomemRateLimit, takeExomemRateLimit } from "./rate-limit";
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
 * a thief locked no way to unlock. A pair's miss counts no app miss, since the app is locked
 * already; the session's pair budget bounds the guesses instead, and a right pair draws none of it.
 * The budget is per session, not per tenant: a tenant budget would let a thief's session spend the
 * owner's own tries and shut the owner out of every unwrap.
 *
 * The caller holds the tenant row and must commit its transaction on a refusal — return it, then
 * throw once the transaction has ended — so the try counted here, and the lock a miss at the
 * limit takes, are never rolled back.
 */
export async function lockAppRefusal(
  tx: ExomemSql,
  account: FactorAccount,
  codes: LockAppCodes,
  actor: { sessionId: string }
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
  // Taken before the compare, so parallel guesses cannot pass the budget. The take commits on its
  // own and holds no row this transaction needs, so it neither waits on the ceremony nor rolls back.
  const budget = EXOMEM_RATE_LIMITS.tenantLockAppPairSession;
  if (!(await takeExomemRateLimit(budget, actor.sessionId))) return exomemErrors.rateLimited();
  const passed = await acceptConsecutiveAppCodes(tx, {
    tenantId,
    code,
    nextCode,
    ring,
    whenLocked: true,
  });
  if (!passed) return exomemErrors.authenticatorPairRequired();
  await giveBackExomemRateLimit(budget, actor.sessionId);
  await clearAppLock(tx, tenantId);
  return null;
}
