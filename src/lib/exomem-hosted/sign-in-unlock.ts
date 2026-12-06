import { executeExomemSql, findOwnerTenantId } from "./db";
import { clientNetworkKey } from "./oauth-http";
import {
  canonicalNetworkAddress,
  EXOMEM_RATE_LIMITS,
  hashRateLimitKey,
  normalizedEmailRateLimitKey,
} from "./rate-limit";

type Budget = [(typeof EXOMEM_RATE_LIMITS)[keyof typeof EXOMEM_RATE_LIMITS], string];

/**
 * The operator's unlock for sign-in codes (runbook, "Unlock sign-in codes"). It clears every
 * budget that can hold one person's sign-in shut: the owner's account failure budget, a new
 * person's email address failure budget and the address's start budget, and with
 * `networkAddress` that network address's failure and start budgets. A browser that signed in
 * before and spent its own failure budget counts as an unknown browser, so clearing the account's
 * budget lets it sign in too. It never signs anybody in, and it changes no code, token or
 * session: the person asks for a new code. Returns how many budget rows it cleared, so the
 * operator sees whether anything was spent.
 */
export async function unlockSignInCodes(input: {
  email: string;
  networkAddress?: string | null;
}): Promise<{ cleared: number; account: boolean }> {
  const emailKey = normalizedEmailRateLimitKey(input.email);
  const tenantId = await findOwnerTenantId(emailKey);
  const budgets: Budget[] = [
    [EXOMEM_RATE_LIMITS.signInCodeFailureEmail, emailKey],
    [EXOMEM_RATE_LIMITS.startEmail, emailKey],
  ];
  if (tenantId) budgets.push([EXOMEM_RATE_LIMITS.signInCodeFailureAccount, tenantId]);
  if (input.networkAddress) {
    budgets.push(
      [EXOMEM_RATE_LIMITS.signInCodeFailureNetwork, clientNetworkKey(input.networkAddress)],
      // The same key as the start route's, so any spelling of the address clears its budget.
      [EXOMEM_RATE_LIMITS.startIp, canonicalNetworkAddress(input.networkAddress)]
    );
  }
  let cleared = 0;
  for (const [rule, value] of budgets) {
    const deleted = await executeExomemSql`
      /* exomem:sign-in-unlock-bucket */
      DELETE FROM exomem_rate_limit_buckets
      WHERE scope = ${rule.scope} AND key_digest = ${hashRateLimitKey(rule, value)}
      RETURNING scope
    `;
    cleared += deleted.rows.length;
  }
  return { cleared, account: tenantId !== null };
}
