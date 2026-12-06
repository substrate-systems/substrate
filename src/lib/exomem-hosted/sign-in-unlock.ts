import { executeExomemSql } from "./db";
import { clientNetworkKey } from "./oauth-http";
import { EXOMEM_RATE_LIMITS, hashRateLimitKey, normalizedEmailRateLimitKey } from "./rate-limit";

/**
 * The operator's unlock for sign-in codes (runbook, "Unlock sign-in codes"). It clears every
 * failure budget that can hold one person's sign-in shut: the owner's account budget and a new
 * person's email address budget, and with `networkAddress` that network address's budget. A
 * browser that signed in before and spent its own budget counts as an unknown browser, so
 * clearing the account's budget lets it sign in too. It never signs anybody in, and it changes
 * no code, token or session: the person asks for a new code. Returns how many budget rows it
 * cleared, so the operator sees whether anything was spent.
 */
export async function unlockSignInCodes(input: {
  email: string;
  networkAddress?: string | null;
}): Promise<{ cleared: number; account: boolean }> {
  const emailKey = normalizedEmailRateLimitKey(input.email);
  const { rows } = await executeExomemSql`
    /* exomem:sign-in-unlock-owner */
    SELECT tenant.id::text AS tenant_id
    FROM exomem_tenants AS tenant
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id
    WHERE owner.email = ${emailKey} AND tenant.deleted_at IS NULL
  `;
  const tenantId = (rows[0] as { tenant_id: string } | undefined)?.tenant_id ?? null;
  const budgets: [(typeof EXOMEM_RATE_LIMITS)[keyof typeof EXOMEM_RATE_LIMITS], string][] = [
    [EXOMEM_RATE_LIMITS.signInCodeFailureEmail, emailKey],
  ];
  if (tenantId) budgets.push([EXOMEM_RATE_LIMITS.signInCodeFailureAccount, tenantId]);
  if (input.networkAddress) {
    budgets.push([
      EXOMEM_RATE_LIMITS.signInCodeFailureNetwork,
      clientNetworkKey(input.networkAddress),
    ]);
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
