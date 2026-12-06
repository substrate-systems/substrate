import { executeExomemSql } from "./db";
import { clientNetworkBlockKey, clientNetworkKey } from "./oauth-http";
import { EXOMEM_RATE_LIMITS, hashRateLimitKey, normalizedEmailRateLimitKey } from "./rate-limit";

/**
 * The operator's unlock for sign-in codes (runbook, "Unlock sign-in codes"). It clears the
 * failure budgets that a stranger's wrong codes can spend for one email address: the owner's
 * account budget across every network, and a new person's email budget across every network.
 * With `networkAddress` it also clears that address's own budget and the address's network-block
 * share for the account or email, for a person behind a network that a guesser spent. It never
 * signs anybody in, and it changes no code, token or session: the person asks for a new code.
 * Returns how many budget rows it cleared, so the operator sees whether anything was spent.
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
  const owners = [
    ...(tenantId
      ? [
          {
            ceiling: EXOMEM_RATE_LIMITS.signInCodeFailureAccount,
            block: EXOMEM_RATE_LIMITS.signInCodeFailureAccountNetwork,
            key: tenantId,
          },
        ]
      : []),
    {
      ceiling: EXOMEM_RATE_LIMITS.signInCodeFailureEmail,
      block: EXOMEM_RATE_LIMITS.signInCodeFailureEmailNetwork,
      key: emailKey,
    },
  ];
  const buckets: { scope: string; digest: string }[] = [];
  for (const owner of owners) {
    buckets.push({
      scope: owner.ceiling.scope,
      digest: hashRateLimitKey(owner.ceiling, owner.key),
    });
    if (input.networkAddress) {
      const value = `${owner.key} ${clientNetworkBlockKey(input.networkAddress)}`;
      buckets.push({ scope: owner.block.scope, digest: hashRateLimitKey(owner.block, value) });
    }
  }
  if (input.networkAddress) {
    const rule = EXOMEM_RATE_LIMITS.signInCodeFailureNetwork;
    buckets.push({
      scope: rule.scope,
      digest: hashRateLimitKey(rule, clientNetworkKey(input.networkAddress)),
    });
  }
  let cleared = 0;
  for (const bucket of buckets) {
    const deleted = await executeExomemSql`
      /* exomem:sign-in-unlock-bucket */
      DELETE FROM exomem_rate_limit_buckets
      WHERE scope = ${bucket.scope} AND key_digest = ${bucket.digest}
      RETURNING scope
    `;
    cleared += deleted.rows.length;
  }
  return { cleared, account: tenantId !== null };
}
