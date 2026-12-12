import { randomBytes } from "node:crypto";
import type { Pool } from "pg";

/**
 * An owner session holding `checks` email checks that passed just now: the mailbox proof that an
 * email change on an account without a factor spends, one per change (decision 8).
 */
export async function mailboxProvenSession(
  pool: Pool,
  owner: { tenantId: string; userId: string },
  checks = 1
): Promise<{ id: string; tenantId: string; userId: string; reviewerCredentialId: null }> {
  const session = await pool.query<{ id: string }>(
    `INSERT INTO exomem_sessions (user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods)
     VALUES ($1, $2, $3, $4, now() + interval '1 hour', now(), ARRAY['email_code'])
     RETURNING id`,
    [owner.userId, owner.tenantId, randomBytes(32), randomBytes(32)]
  );
  const id = session.rows[0]!.id;
  for (let index = 0; index < checks; index += 1) {
    await pool.query(
      `INSERT INTO exomem_session_email_checks (session_id, code_digest, expires_at, passed_at)
       VALUES ($1, $2, now() + interval '15 minutes', now())`,
      [id, randomBytes(32)]
    );
  }
  return { id, tenantId: owner.tenantId, userId: owner.userId, reviewerCredentialId: null };
}
