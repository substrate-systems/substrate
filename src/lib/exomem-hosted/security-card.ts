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
import type { AuthMethod, FactorActor } from "./sign-in-factor-state";

export type SecurityCard = {
  session: "owner" | "recovery";
  pendingEnrolment: boolean;
  /** Active passkeys only: ten at most (decision 3). */
  passkeys: PasskeyView[];
  authenticatorApp: AuthenticatorAppView | null;
  codeKeys: { id: string; kind: CodeKeyKind; version: number; createdAt: string }[];
  methods: AuthMethod[];
  authenticatedAt: string | null;
  factorCheckedAt: string | null;
};

export async function readSecurityCard(actor: FactorActor): Promise<SecurityCard> {
  const ownerSessionId = actor.kind === "owner" ? actor.sessionId : null;
  const recoverySessionId = actor.kind === "recovery" ? actor.recoverySessionId : null;
  const { rows } = await executeExomemSql`
    /* exomem:security-card */
    WITH proof AS (
      SELECT authenticated_at, auth_methods, factor_checked_at FROM exomem_sessions
      WHERE id = ${ownerSessionId}::uuid AND tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL AND expires_at > now()
      UNION ALL
      SELECT created_at, auth_methods, NULL::timestamptz FROM exomem_recovery_sessions
      WHERE id = ${recoverySessionId}::uuid AND tenant_id = ${actor.tenantId}::uuid AND revoked_at IS NULL AND expires_at > now()
    )
    SELECT proof.authenticated_at, proof.auth_methods, proof.factor_checked_at,
      tenant.factors_pending_since IS NOT NULL AS pending_enrolment,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', code_key.id, 'kind', code_key.kind,
          'version', code_key.version, 'createdAt', code_key.created_at) ORDER BY code_key.version)
        FROM exomem_code_keys AS code_key
        WHERE code_key.tenant_id = tenant.id AND code_key.revoked_at IS NULL), '[]'::jsonb) AS code_keys
    FROM proof
    JOIN exomem_tenants AS tenant ON tenant.id = ${actor.tenantId}::uuid AND tenant.deleted_at IS NULL
  `;
  const row = rows[0] as
    | {
        authenticated_at: Date | null;
        auth_methods: AuthMethod[];
        factor_checked_at: Date | null;
        pending_enrolment: boolean;
        code_keys: { id: string; kind: CodeKeyKind; version: number; createdAt: string }[];
      }
    | undefined;
  if (!row) throw actor.kind === "owner" ? exomemErrors.sessionInvalid() : exomemErrors.recoverySessionInvalid();
  const [passkeys, authenticatorApp] = await Promise.all([
    listActivePasskeys(executeExomemSql, actor.tenantId),
    readAuthenticatorApp(executeExomemSql, actor.tenantId),
  ]);
  return {
    session: actor.kind,
    pendingEnrolment: row.pending_enrolment,
    passkeys,
    authenticatorApp,
    codeKeys: row.code_keys.map((key) => ({ ...key, createdAt: new Date(key.createdAt).toISOString() })),
    methods: row.auth_methods,
    authenticatedAt: row.authenticated_at?.toISOString() ?? null,
    factorCheckedAt: row.factor_checked_at?.toISOString() ?? null,
  };
}
