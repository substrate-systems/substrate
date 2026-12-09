/** The tenant-lock authenticator-app gate: enrolled means required, and locked fails closed. */

import { acceptAppCode, tryAppCode } from "./authenticator-app";
import type { ExomemSql } from "./db";
import { exomemErrors } from "./errors";
import type { FactorAccount } from "./sign-in-factor-state";
import { totpSeedKeyRing } from "./sign-in-factor-settings";

/**
 * Checks the app code for one lock ceremony. No confirmed app means the deployment's optional
 * factor is absent; a confirmed locked app refuses the ceremony until the owner removes or
 * re-enrols it, because otherwise burning its misses would remove the gate.
 */
export async function lockTotpPasses(
  tx: ExomemSql,
  account: FactorAccount,
  totpCode: string | null | undefined
): Promise<boolean> {
  if (!account.app?.confirmed) return true;
  if (account.app.locked) throw exomemErrors.authenticatorLocked();
  if (typeof totpCode !== "string" || totpCode.length === 0) return false;
  return tryAppCode(account.tenantId, () =>
    acceptAppCode(tx, { tenantId: account.tenantId, code: totpCode, ring: totpSeedKeyRing() })
  );
}
