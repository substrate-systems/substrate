/**
 * Home's security card (decision 12): the account's active factors, its code keys and what the
 * session proved, read without a lock in a constant number of indexed queries. A recovery session
 * reads the same card, with the account pending enrolment.
 */

import { executeExomemSql } from "./db";
import { exomemErrors } from "./errors";
import { readAuthenticatorApp, type AuthenticatorAppView } from "./authenticator-app";
import type { CodeKeyKind } from "./ceremony-proof";
import { listActivePasskeys, type PasskeyView } from "./passkeys";
import { appsDisconnectedByRecovery, type DisconnectedApps } from "./recovery-disconnected-apps";
import {
  RESET_PROOF_FACTOR_METHODS,
  signInMailboxProofUntil,
  type AuthMethod,
  type FactorActor,
} from "./sign-in-factor-state";
import { SIGN_IN_RESET_BLOCK_MS } from "../exomem/access-limits";

export type SecurityCard = {
  session: "owner" | "recovery";
  pendingEnrolment: boolean;
  /** Active passkeys only: ten at most (decision 3). */
  passkeys: PasskeyView[];
  authenticatorApp: AuthenticatorAppView | null;
  codeKeys: { id: string; kind: CodeKeyKind; version: number; createdAt: string }[];
  /** The highest version any code key of the account ever held, revoked ones included; 0 for none. A new key takes a higher one. */
  highestCodeKeyVersion: number;
  methods: AuthMethod[];
  authenticatedAt: string | null;
  factorCheckedAt: string | null;
  /** Until when the session's own sign-in still proves the mailbox; null when it is used or never did. */
  mailboxProofUntil: string | null;
  /** When the owner chose "Not now" on the recommendation, for this account; null if never. */
  recommendationDismissedAt: string | null;
  /**
   * The apps that the account's last recovery disconnected, for an owner session after that recovery
   * finished and until the owner acknowledges the list; null otherwise.
   */
  recovery: DisconnectedApps | null;
  /**
   * The account's sign-in reset for an owner session (add-sign-in-reset decision 2): the waiting
   * one with its due time for "Cancel the reset", or the owner-proved one a proof cancelled within
   * the restart block, which the card warns about with a lift for a factor-proved session.
   * `null` otherwise and for a recovery session. `cancellable` tells the waiting card whether
   * this session proved a factor — only then does the Home cancel button work, so the card
   * offers a factor check instead when it did not.
   */
  reset:
    | { state: "waiting"; requestedAt: string; dueAt: string; cancellable: boolean }
    | { state: "cancelled"; requestedAt: string; endedAt: string; cancelReason: string; blockedUntil: string; liftable: boolean }
    | null;
};

export type SecurityCardRead = {
  card: SecurityCard;
  /** The account's WebAuthn user handle as unpadded base64url; null until its first passkey. */
  webauthnUserHandle: string | null;
};

export async function readSecurityCard(actor: FactorActor): Promise<SecurityCardRead> {
  const ownerSessionId = actor.kind === "owner" ? actor.sessionId : null;
  const recoverySessionId = actor.kind === "recovery" ? actor.recoverySessionId : null;
  const { rows } = await executeExomemSql`
    /* exomem:security-card */
    WITH proof AS (
      SELECT authenticated_at, auth_methods, factor_checked_at, sign_in_check_used_at FROM exomem_sessions
      WHERE id = ${ownerSessionId}::uuid AND tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL AND expires_at > now()
      UNION ALL
      SELECT created_at, auth_methods, NULL::timestamptz, sign_in_check_used_at FROM exomem_recovery_sessions
      WHERE id = ${recoverySessionId}::uuid AND tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL AND expires_at > now()
    )
    SELECT proof.authenticated_at, proof.auth_methods, proof.factor_checked_at, proof.sign_in_check_used_at,
      tenant.factors_pending_since IS NOT NULL AS pending_enrolment,
      tenant.webauthn_user_handle, tenant.factor_recommendation_dismissed_at,
      tenant.recovered_at IS NOT NULL
        AND (tenant.recovery_acknowledged_at IS NULL OR tenant.recovery_acknowledged_at < tenant.recovered_at)
        AS recovery_unacknowledged,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', code_key.id, 'kind', code_key.kind,
          'version', code_key.version, 'createdAt', code_key.created_at) ORDER BY code_key.version)
        FROM exomem_code_keys AS code_key
        WHERE code_key.tenant_id = tenant.id AND code_key.revoked_at IS NULL), '[]'::jsonb) AS code_keys,
      COALESCE((SELECT max(code_key.version) FROM exomem_code_keys AS code_key WHERE code_key.tenant_id = tenant.id), 0)
        AS highest_code_key_version,
      (SELECT jsonb_build_object(
          'requestedAt', extract(epoch from reset.requested_at) * 1000,
          'dueAt', extract(epoch from reset.due_at) * 1000)
        FROM exomem_sign_in_resets AS reset
        WHERE reset.tenant_id = tenant.id AND reset.state = 'waiting') AS waiting_reset,
      (SELECT jsonb_build_object(
          'requestedAt', extract(epoch from reset.requested_at) * 1000,
          'endedAt', extract(epoch from reset.ended_at) * 1000,
          'cancelReason', reset.cancel_reason,
          'blockedUntil', extract(epoch from tenant.sign_in_reset_blocked_at + ${SIGN_IN_RESET_BLOCK_MS} * interval '1 millisecond') * 1000)
        FROM exomem_sign_in_resets AS reset
        WHERE reset.tenant_id = tenant.id AND reset.state = 'cancelled' AND reset.owner_proved
          AND tenant.sign_in_reset_blocked_at > now() - ${SIGN_IN_RESET_BLOCK_MS} * interval '1 millisecond'
        ORDER BY reset.ended_at DESC LIMIT 1) AS cancelled_reset
    FROM proof
    JOIN exomem_tenants AS tenant ON tenant.id = ${actor.tenantId}::uuid AND tenant.deleted_at IS NULL
  `;
  const row = rows[0] as
    | {
        authenticated_at: Date | null;
        auth_methods: AuthMethod[];
        factor_checked_at: Date | null;
        sign_in_check_used_at: Date | null;
        pending_enrolment: boolean;
        webauthn_user_handle: Buffer | null;
        factor_recommendation_dismissed_at: Date | null;
        recovery_unacknowledged: boolean;
        code_keys: { id: string; kind: CodeKeyKind; version: number; createdAt: string }[];
        highest_code_key_version: number;
        waiting_reset: { requestedAt: number; dueAt: number } | null;
        cancelled_reset: { requestedAt: number; endedAt: number; cancelReason: string; blockedUntil: number } | null;
      }
    | undefined;
  if (!row) throw actor.kind === "owner" ? exomemErrors.sessionInvalid() : exomemErrors.recoverySessionInvalid();
  const showRecovery = actor.kind === "owner" && !row.pending_enrolment && row.recovery_unacknowledged;
  const [passkeys, authenticatorApp, recovery] = await Promise.all([
    listActivePasskeys(executeExomemSql, actor.tenantId),
    readAuthenticatorApp(executeExomemSql, actor.tenantId),
    showRecovery ? appsDisconnectedByRecovery(executeExomemSql, actor.tenantId) : Promise.resolve(null),
  ]);
  const mailboxProofUntil = signInMailboxProofUntil(actor.kind, {
    authenticatedAt: row.authenticated_at,
    authMethods: row.auth_methods,
    signInCheckUsedAt: row.sign_in_check_used_at,
  });
  return {
    card: {
      session: actor.kind,
      pendingEnrolment: row.pending_enrolment,
      passkeys,
      authenticatorApp,
      codeKeys: row.code_keys.map((key) => ({ ...key, createdAt: new Date(key.createdAt).toISOString() })),
      highestCodeKeyVersion: Number(row.highest_code_key_version),
      methods: row.auth_methods,
      authenticatedAt: row.authenticated_at?.toISOString() ?? null,
      factorCheckedAt: row.factor_checked_at?.toISOString() ?? null,
      mailboxProofUntil: mailboxProofUntil?.toISOString() ?? null,
      recommendationDismissedAt: row.factor_recommendation_dismissed_at?.toISOString() ?? null,
      recovery,
      reset:
        actor.kind !== "owner"
          ? null
          : row.waiting_reset
            ? {
                state: "waiting" as const,
                requestedAt: new Date(row.waiting_reset.requestedAt).toISOString(),
                dueAt: new Date(row.waiting_reset.dueAt).toISOString(),
                cancellable: row.auth_methods.some((method) => RESET_PROOF_FACTOR_METHODS.includes(method)),
              }
            : row.cancelled_reset
              ? {
                  state: "cancelled" as const,
                  requestedAt: new Date(row.cancelled_reset.requestedAt).toISOString(),
                  endedAt: new Date(row.cancelled_reset.endedAt).toISOString(),
                  cancelReason: row.cancelled_reset.cancelReason,
                  blockedUntil: new Date(row.cancelled_reset.blockedUntil).toISOString(),
                  liftable: row.auth_methods.some((method) => RESET_PROOF_FACTOR_METHODS.includes(method)),
                }
              : null,
    },
    webauthnUserHandle: row.webauthn_user_handle?.toString("base64url") ?? null,
  };
}

/** Home's "Not now" on the recommendation, kept for the account. */
export async function dismissFactorRecommendation(actor: FactorActor): Promise<string> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  const { rows } = await executeExomemSql`
    /* exomem:dismiss-factor-recommendation */
    UPDATE exomem_tenants AS tenant SET factor_recommendation_dismissed_at = now()
    FROM exomem_sessions AS session
    WHERE tenant.id = ${actor.tenantId}::uuid AND session.id = ${actor.sessionId}::uuid
      AND session.tenant_id = tenant.id AND session.revoked_at IS NULL AND session.expires_at > now()
    RETURNING tenant.factor_recommendation_dismissed_at
  `;
  const row = rows[0] as { factor_recommendation_dismissed_at: Date } | undefined;
  if (!row) throw exomemErrors.sessionInvalid();
  return row.factor_recommendation_dismissed_at.toISOString();
}

/** The owner has seen the apps that the last recovery disconnected: Home stops listing them. */
export async function acknowledgeRecovery(actor: FactorActor): Promise<void> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  const { rows } = await executeExomemSql`
    /* exomem:acknowledge-recovery */
    UPDATE exomem_tenants AS tenant SET recovery_acknowledged_at = now()
    FROM exomem_sessions AS session
    WHERE tenant.id = ${actor.tenantId}::uuid AND session.id = ${actor.sessionId}::uuid
      AND session.tenant_id = tenant.id AND session.revoked_at IS NULL AND session.expires_at > now()
      AND tenant.factors_pending_since IS NULL
    RETURNING tenant.id
  `;
  if (rows.length === 0) throw exomemErrors.sessionInvalid();
}
