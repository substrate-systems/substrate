import { executeExomemSql } from "./db";
import { RECORDED_BROWSER_DAYS } from "./recorded-browsers";

type SignInFactorStatePruned = {
  usedChallenges: number;
  pendingSignIns: number;
  emailChecks: number;
  recoverySessions: number;
  unconfirmedApps: number;
  recordedBrowsers: number;
};

/**
 * Deletes sign-in factor rows that can no longer do anything: used ceremony challenges and proofs
 * past their expiry, which can no longer verify, and expired second steps, email checks and
 * recovery sessions, and authenticator-app enrolments that expired unconfirmed. A recovery session's
 * email checks go with it. Recorded browsers without a sign-in for as long as their cookie lasts go
 * too. Each table loses at most `limit` rows per run, oldest first, by its index; the reconcile cron
 * calls it every run.
 */
export async function pruneExpiredSignInFactorState(
  limit = 1_000
): Promise<SignInFactorStatePruned> {
  const bounded = Math.max(1, Math.min(Math.floor(limit), 10_000));
  const usedChallenges = await executeExomemSql`
    /* exomem:prune-sign-in-used-challenges */
    DELETE FROM exomem_sign_in_used_challenges WHERE challenge_digest IN (
      SELECT challenge_digest FROM exomem_sign_in_used_challenges
      WHERE expires_at <= now() ORDER BY expires_at LIMIT ${bounded}
    )
    RETURNING 1
  `;
  const pendingSignIns = await executeExomemSql`
    /* exomem:prune-sign-in-pending */
    DELETE FROM exomem_sign_in_pending WHERE id IN (
      SELECT id FROM exomem_sign_in_pending
      WHERE expires_at <= now() ORDER BY expires_at LIMIT ${bounded}
    )
    RETURNING 1
  `;
  const emailChecks = await executeExomemSql`
    /* exomem:prune-session-email-checks */
    DELETE FROM exomem_session_email_checks WHERE id IN (
      SELECT id FROM exomem_session_email_checks
      WHERE expires_at <= now() ORDER BY expires_at LIMIT ${bounded}
    )
    RETURNING 1
  `;
  const recoverySessions = await executeExomemSql`
    /* exomem:prune-recovery-sessions */
    DELETE FROM exomem_recovery_sessions WHERE id IN (
      SELECT id FROM exomem_recovery_sessions
      WHERE expires_at <= now() ORDER BY expires_at LIMIT ${bounded}
    )
    RETURNING 1
  `;
  const unconfirmedApps = await executeExomemSql`
    /* exomem:prune-unconfirmed-authenticator-apps */
    DELETE FROM exomem_totp_authenticators WHERE id IN (
      SELECT id FROM exomem_totp_authenticators
      WHERE confirmed_at IS NULL AND expires_at <= now() ORDER BY expires_at LIMIT ${bounded}
    )
    RETURNING 1
  `;
  const recordedBrowsers = await executeExomemSql`
    /* exomem:prune-recorded-browsers */
    DELETE FROM exomem_recorded_browsers WHERE (tenant_id, browser_digest) IN (
      SELECT tenant_id, browser_digest FROM exomem_recorded_browsers
      WHERE last_signed_in_at <= now() - ${RECORDED_BROWSER_DAYS} * interval '1 day'
      ORDER BY last_signed_in_at LIMIT ${bounded}
    )
    RETURNING 1
  `;
  return {
    usedChallenges: usedChallenges.rows.length,
    pendingSignIns: pendingSignIns.rows.length,
    emailChecks: emailChecks.rows.length,
    recoverySessions: recoverySessions.rows.length,
    unconfirmedApps: unconfirmedApps.rows.length,
    recordedBrowsers: recordedBrowsers.rows.length,
  };
}
