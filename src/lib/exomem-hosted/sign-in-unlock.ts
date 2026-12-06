import { executeExomemSql, findOwnerTenantId } from "./db";
import { clientNetworkKey } from "./oauth-http";
import {
  canonicalNetworkAddress,
  EXOMEM_RATE_LIMITS,
  hashRateLimitKey,
  normalizedEmailRateLimitKey,
} from "./rate-limit";

type BudgetName = keyof typeof EXOMEM_RATE_LIMITS;

/**
 * The operator's unlock for sign-in codes (runbook, "Unlock sign-in codes"). It clears every
 * budget that can hold one person's sign-in shut: the owner's account failure budget, a new
 * person's email address failure budget and the address's start budget, and with
 * `networkAddress` that network address's failure and start budgets. A browser that signed in
 * before and spent its own failure budget counts as an unknown browser, so clearing the account's
 * budget reaches it too. It never signs anybody in, and it changes no code, token or session.
 *
 * `spent` names the budgets that had reached their limit inside their current window, the ones
 * that were refusing. A budget that only held some tries, such as the person's own start request,
 * is cleared but not named, so an empty `spent` means the refusal has another cause.
 */
export async function unlockSignInCodes(input: {
  email: string;
  networkAddress?: string | null;
}): Promise<{ spent: BudgetName[]; account: boolean }> {
  const emailKey = normalizedEmailRateLimitKey(input.email);
  const tenantId = await findOwnerTenantId(emailKey);
  const budgets: [BudgetName, string][] = [
    ["signInCodeFailureEmail", emailKey],
    ["startEmail", emailKey],
  ];
  if (tenantId) budgets.push(["signInCodeFailureAccount", tenantId]);
  if (input.networkAddress) {
    budgets.push(
      ["signInCodeFailureNetwork", clientNetworkKey(input.networkAddress)],
      // The same key as the start route's, so any spelling of the address clears its budget.
      ["startIp", canonicalNetworkAddress(input.networkAddress)]
    );
  }
  const spent: BudgetName[] = [];
  for (const [name, value] of budgets) {
    const rule = EXOMEM_RATE_LIMITS[name];
    const { rows } = await executeExomemSql`
      /* exomem:sign-in-unlock-bucket */
      DELETE FROM exomem_rate_limit_buckets
      WHERE scope = ${rule.scope} AND key_digest = ${hashRateLimitKey(rule, value)}
      RETURNING admitted_count >= ${rule.limit}
        AND window_started_at > now() - ${rule.windowSeconds} * interval '1 second' AS spent
    `;
    if ((rows[0] as { spent?: boolean } | undefined)?.spent) spent.push(name);
  }
  return { spent, account: tenantId !== null };
}
