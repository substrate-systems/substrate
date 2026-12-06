/**
 * Recovery with a recovery or contact code (decision 7, tasks 5.5-5.6). From the second step, the
 * browser asks for a challenge, signs it with a key it derives from the typed code, and a valid
 * signature recovers the account in one transaction that locks the tenant row first. A recovery
 * session then serves only factor enrolment, which ends pending enrolment.
 */

import { randomBytes } from "node:crypto";
import { verifyCodeKeySignatures, type CodeKeySignature } from "./code-keys";
import { executeExomemSql, RECOVERY_SESSION_TTL_MS, withExomemTransaction, type ExomemSql } from "./db";
import { exomemErrors } from "./errors";
import { emitAccessEvent } from "./http";
import { OAUTH_FAMILY_END_REASON } from "./oauth-family-end";
import { EXOMEM_RATE_LIMITS, giveBackExomemRateLimit, takeExomemRateLimit } from "./rate-limit";
import { countPendingTry, SIGN_IN_PENDING_MAX_TRIES, takeOwnerCodeBudgets } from "./second-step";
import { mintSessionMaterial, type SessionMaterial } from "./sessions";
import { checkCeremonyChallenge, consumeChallengeDigest, mintCeremonyChallenge } from "./sign-in-challenge";
import { queueFactorNotice, type FactorActor } from "./sign-in-factor-state";
import { actorBinding } from "./passkeys";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";

export type RecoveryChallenge = {
  tenantId: string;
  /** Each active code key, by ID and version: the client derives one key pair per version. */
  codeKeys: { id: string; version: number }[];
  /** 32 bytes in lowercase hex, which the client signs (decision 6 step 5). */
  challenge: string;
};

/**
 * Stores a fresh 32-byte challenge on the pending sign-in and returns it with the account's active
 * code keys. Asking again replaces the challenge; it counts no try.
 */
export async function recoveryChallenge(pendingDigest: Buffer): Promise<RecoveryChallenge> {
  const challenge = randomBytes(32);
  const { rows } = await executeExomemSql`
    /* exomem:recovery-challenge */
    WITH pending AS (
      UPDATE exomem_sign_in_pending SET recovery_challenge = ${challenge}
      WHERE secret_digest = ${pendingDigest} AND expires_at > now() AND tries < ${SIGN_IN_PENDING_MAX_TRIES}
      RETURNING tenant_id
    )
    SELECT pending.tenant_id,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', code_key.id, 'version', code_key.version) ORDER BY code_key.version)
        FROM exomem_code_keys AS code_key
        WHERE code_key.tenant_id = pending.tenant_id AND code_key.revoked_at IS NULL), '[]'::jsonb) AS code_keys
    FROM pending
  `;
  const row = rows[0] as { tenant_id: string; code_keys: { id: string; version: number }[] } | undefined;
  if (!row) throw exomemErrors.secondStepInvalid();
  if (row.code_keys.length === 0) throw exomemErrors.notFound();
  return { tenantId: row.tenant_id, codeKeys: row.code_keys, challenge: challenge.toString("hex") };
}

/** Revokes every grant of the account with its families, tokens and unexchanged codes. */
async function revokeEveryGrant(tx: ExomemSql, tenantId: string): Promise<void> {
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

/**
 * Everything a recovery ends, in the caller's transaction after the tenant lock: passkeys, the
 * authenticator app, owner sessions, pending sign-ins, recovery sessions, pending email changes and
 * every grant. Service credentials stay; the shared tenant predicate refuses them until a factor.
 */
async function applyRecovery(tx: ExomemSql, tenantId: string): Promise<void> {
  await tx`
    /* exomem:recovery-revoke-passkeys */
    UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'recovery'
    WHERE tenant_id = ${tenantId}::uuid AND revoked_at IS NULL
  `;
  await tx`
    /* exomem:recovery-remove-app */
    UPDATE exomem_totp_authenticators SET removed_at = now()
    WHERE tenant_id = ${tenantId}::uuid AND removed_at IS NULL
  `;
  await tx`
    /* exomem:recovery-revoke-sessions */
    UPDATE exomem_sessions SET revoked_at = now() WHERE tenant_id = ${tenantId}::uuid AND revoked_at IS NULL
  `;
  await tx`
    /* exomem:recovery-revoke-recovery-sessions */
    UPDATE exomem_recovery_sessions SET revoked_at = now() WHERE tenant_id = ${tenantId}::uuid AND revoked_at IS NULL
  `;
  await tx`/* exomem:recovery-drop-pending */ DELETE FROM exomem_sign_in_pending WHERE tenant_id = ${tenantId}::uuid`;
  await tx`/* exomem:recovery-drop-email-change */ DELETE FROM exomem_email_changes WHERE tenant_id = ${tenantId}::uuid`;
  await revokeEveryGrant(tx, tenantId);
  await tx`
    /* exomem:recovery-set-pending-enrolment */
    UPDATE exomem_tenants SET factors_pending_since = now(), recovered_at = now() WHERE id = ${tenantId}::uuid
  `;
}

export type RecoveryOutcome = { tenantId: string; recovery: SessionMaterial & { recoverySessionId: string } };

/**
 * Recovers the account from the second step with code-key signatures over the pending sign-in's
 * challenge, one per active key. One call is one try: a refusal draws the pending sign-in's tries
 * and the code-miss budgets once, however many signatures it carried.
 */
export async function recoverWithCode(
  pendingDigest: Buffer,
  input: { signatures: readonly CodeKeySignature[]; deviceCookie: string | null; network: string }
): Promise<RecoveryOutcome> {
  const pending = await countPendingTry(pendingDigest);
  const giveBack = await takeOwnerCodeBudgets({ tenantId: pending.tenant_id, deviceCookie: input.deviceCookie, network: input.network });
  if (!giveBack) {
    // The pending sign-in still has tries left; the spent budget is a wait, not a new sign-in.
    emitAccessEvent({ event: "access.recovery.refused", outcome: "denied", tenantId: pending.tenant_id, stage: "budget" });
    throw exomemErrors.rateLimited();
  }
  const material = mintSessionMaterial();
  material.expiresAt = new Date(Date.now() + RECOVERY_SESSION_TTL_MS);
  const outcome = await withExomemTransaction(async (tx) => {
    // The tenant row FOR UPDATE first: every session insert and factor change takes it, so none
    // interleaves with the recovery.
    const locked = await tx`
      /* exomem:recovery-lock-tenant */
      SELECT tenant.id, tenant.marketplace_reviewer_purpose, tenant.time_zone, tenant.email_scheme, tenant.theme_choice,
             owner.email::text AS email
      FROM exomem_tenants AS tenant
      JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
      WHERE tenant.id = ${pending.tenant_id}::uuid AND tenant.status IN ('provisioning', 'active', 'suspended')
        AND tenant.deleted_at IS NULL
      FOR UPDATE OF tenant
    `;
    const tenant = locked.rows[0] as
      | { id: string; marketplace_reviewer_purpose: boolean; time_zone: string | null; email_scheme: ExomemEmailScheme | null; theme_choice: ExomemThemeChoice | null; email: string }
      | undefined;
    if (!tenant || tenant.marketplace_reviewer_purpose) return null;
    const challengeRows = await tx`
      /* exomem:recovery-read-challenge */
      SELECT recovery_challenge FROM exomem_sign_in_pending
      WHERE id = ${pending.id}::uuid AND expires_at > now() AND recovery_challenge IS NOT NULL
      FOR UPDATE
    `;
    const challenge = (challengeRows.rows[0] as { recovery_challenge: Buffer } | undefined)?.recovery_challenge;
    if (!challenge) return null;
    const key = await verifyCodeKeySignatures(tx, { tenantId: tenant.id, challenge, signatures: input.signatures });
    if (!key) return null;
    await applyRecovery(tx, tenant.id);
    const inserted = await tx`
      /* exomem:recovery-session */
      INSERT INTO exomem_recovery_sessions (tenant_id, session_digest, csrf_digest, auth_methods, expires_at)
      VALUES (${tenant.id}::uuid, ${material.sessionDigest}, ${material.csrfDigest},
              ARRAY['email_code', 'code_key']::text[], ${material.expiresAt.toISOString()})
      RETURNING id
    `;
    await queueFactorNotice(
      tx,
      { tenantId: tenant.id, email: tenant.email, timeZone: tenant.time_zone, emailScheme: tenant.email_scheme, themeChoice: tenant.theme_choice },
      { change: "recovered", dedupeKey: `recovered:${inserted.rows[0]!.id as string}` }
    );
    return { recoverySessionId: inserted.rows[0]!.id as string };
  });
  if (!outcome) {
    emitAccessEvent({ event: "access.recovery.refused", outcome: "denied", tenantId: pending.tenant_id });
    throw exomemErrors.factorRefused();
  }
  await giveBack();
  emitAccessEvent({ event: "access.recovery.completed", outcome: "succeeded", tenantId: pending.tenant_id });
  return { tenantId: pending.tenant_id, recovery: { ...material, recoverySessionId: outcome.recoverySessionId } };
}

/**
 * A code-key signature inside a recovery session that an emailed code opened (decision 7's
 * "a session that came from a recovery has one"): the challenge binds the recovery session, and
 * a valid signature adds `code_key` to its methods. A refused call draws the session's own budget once.
 */
export function recoverySessionCodeChallenge(actor: FactorActor): { challenge: string; expiresAt: string } {
  if (actor.kind !== "recovery") throw exomemErrors.recoverySessionInvalid();
  const minted = mintCeremonyChallenge("factor_check", actorBinding(actor));
  return { challenge: minted.challenge, expiresAt: minted.expiresAt.toISOString() };
}

export async function proveCodeKeyInRecoverySession(
  actor: FactorActor,
  input: { challenge: string; signatures: readonly CodeKeySignature[] }
): Promise<void> {
  if (actor.kind !== "recovery") throw exomemErrors.recoverySessionInvalid();
  const checked = checkCeremonyChallenge(input.challenge, "factor_check", actorBinding(actor));
  const rule = EXOMEM_RATE_LIMITS.recoverySessionCheckFailure;
  if (!(await takeExomemRateLimit(rule, actor.recoverySessionId))) throw exomemErrors.sessionChecksSpent();
  const proved = await withExomemTransaction(async (tx) => {
    await tx`
      /* exomem:recovery-session-lock-tenant */
      SELECT id FROM exomem_tenants WHERE id = ${actor.tenantId}::uuid FOR UPDATE
    `;
    await consumeChallengeDigest(tx, checked.digest, checked.expiresAt);
    // The 32-byte message is the challenge's digest, which this session's challenge binds.
    const key = await verifyCodeKeySignatures(tx, { tenantId: actor.tenantId, challenge: checked.digest, signatures: input.signatures });
    if (!key) return false;
    const { rows } = await tx`
      /* exomem:recovery-session-code-key */
      UPDATE exomem_recovery_sessions
      SET auth_methods = CASE WHEN 'code_key' = ANY (auth_methods) THEN auth_methods ELSE auth_methods || 'code_key'::text END
      WHERE id = ${actor.recoverySessionId}::uuid AND tenant_id = ${actor.tenantId}::uuid
        AND revoked_at IS NULL AND expires_at > now()
      RETURNING id
    `;
    return rows.length === 1;
  });
  if (!proved) throw exomemErrors.factorRefused();
  await giveBackExomemRateLimit(rule, actor.recoverySessionId);
}

/** Ends a recovery session: sign-out from Home's recovery view. */
export async function endRecoverySession(actor: FactorActor): Promise<void> {
  if (actor.kind !== "recovery") throw exomemErrors.recoverySessionInvalid();
  await executeExomemSql`
    /* exomem:end-recovery-session */
    UPDATE exomem_recovery_sessions SET revoked_at = now()
    WHERE id = ${actor.recoverySessionId}::uuid AND revoked_at IS NULL
  `;
}

