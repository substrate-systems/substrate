/**
 * Ending every OAuth grant of an account, shared by recovery and the sign-in reset's finish:
 * each grant with its token families, access tokens and unexchanged authorization codes, in one
 * statement inside the caller's transaction.
 */

import type { ExomemSql } from "./db";
import { OAUTH_FAMILY_END_REASON } from "./oauth-family-end";

/** Revokes every grant of the account with its families, tokens and unexchanged codes. */
export async function revokeEveryGrant(tx: ExomemSql, tenantId: string): Promise<void> {
  await tx`
    /* exomem:recovery-revoke-grants */
    WITH account_grants AS (
      SELECT id FROM exomem_oauth_grants WHERE tenant_id = ${tenantId}::uuid
    ),
    revoked_grants AS (
      UPDATE exomem_oauth_grants AS grant_row SET revoked_at = now(), updated_at = now()
      FROM account_grants WHERE grant_row.id = account_grants.id AND grant_row.revoked_at IS NULL
      RETURNING grant_row.id
    ),
    revoked_families AS (
      UPDATE exomem_oauth_token_families AS family
      SET revoked_at = now(), revoked_reason = COALESCE(family.revoked_reason, ${OAUTH_FAMILY_END_REASON.accountRecovered})
      FROM account_grants WHERE family.grant_id = account_grants.id AND family.revoked_at IS NULL
      RETURNING family.id
    ),
    revoked_tokens AS (
      UPDATE exomem_oauth_access_tokens AS token SET revoked_at = now()
      FROM account_grants WHERE token.grant_id = account_grants.id AND token.revoked_at IS NULL
      RETURNING token.id
    ),
    spent_codes AS (
      UPDATE exomem_oauth_authorization_codes AS code SET consumed_at = now()
      FROM account_grants WHERE code.grant_id = account_grants.id AND code.consumed_at IS NULL
      RETURNING code.id
    )
    SELECT (SELECT count(*) FROM revoked_grants)::int AS grants
  `;
}
