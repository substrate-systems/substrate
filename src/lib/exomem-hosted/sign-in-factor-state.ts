/**
 * The rules every factor change shares: who may change factors, under which lock, with which
 * proof, and what a change does to sessions, pending enrolment and pending email changes.
 * Passkeys, the authenticator app, code keys, the email change and the keys side's interface
 * all go through `lockFactorAccount` and `authorizeFactorChange`, so the rules live once.
 */

import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { readOwnerFactorState, type ExomemSql } from "./db";
import { enqueueExomemEmail } from "./email-outbox";
import { exomemErrors } from "./errors";
import type { SessionMaterial } from "./sessions";
import type { SignInFactorNoticeChange } from "@/lib/email-templates/exomem-sign-in-factors";

/** The values of `exomem_sessions.auth_methods`, as `exomem_auth_methods_known` (0112) declares them. */
export type AuthMethod = "email_code" | "passkey" | "totp" | "code_key" | "invitation";

/** The two factors that the session rule counts. */
export type FactorMethod = Extract<AuthMethod, "passkey" | "totp">;

export const FACTOR_CHECK_WINDOW_MS = 15 * 60 * 1000;
const MAILBOX_PROOF_WINDOW_MS = 10 * 60 * 1000;
const SESSION_CHECK_BUDGET = 10;
export const AUTHENTICATOR_LOCK_AFTER_MISSES = 100;
export const MAX_ACTIVE_PASSKEYS = 10;

/** An owner session or a recovery session, as resolved from its cookie. */
export type FactorActor =
  | { kind: "owner"; sessionId: string; tenantId: string; userId: string; reviewer: boolean }
  | { kind: "recovery"; recoverySessionId: string; tenantId: string };

/** Thrown inside a sign-in path when the account holds a factor: the caller opens the second step. */
export class SecondStepRequired extends Error {
  constructor(readonly tenantId: string) {
    super("the account needs its second step");
    this.name = "SecondStepRequired";
  }
}

/** The account's factor state, read under the tenant row's lock. */
export type FactorAccount = {
  tenantId: string;
  ownerUserId: string;
  email: string;
  timeZone: string | null;
  emailScheme: ExomemEmailScheme | null;
  themeChoice: ExomemThemeChoice | null;
  webauthnUserHandle: Buffer | null;
  pendingEnrolment: boolean;
  activePasskeys: number;
  /** The active authenticator app, confirmed or not; an expired unconfirmed one is left out. */
  app: { id: string; confirmed: boolean; locked: boolean } | null;
  /** True when an active passkey or a confirmed authenticator app exists, locked or not. */
  hasFactor: boolean;
  /** True when the account ever held a passkey or a confirmed authenticator app. */
  heldFactorBefore: boolean;
  activeCodeKeys: { id: string; kind: "recovery" | "contact"; version: number }[];
};

export type ActorSession = {
  authenticatedAt: Date | null;
  authMethods: AuthMethod[];
  factorCheckedAt: Date | null;
  signInCheckUsedAt: Date | null;
  createdAt: Date;
};

/**
 * Locks the tenant row `FOR UPDATE` first (decision 13's lock order), then reads the factors and
 * the actor's session. A revoked or expired session, or one of another account, refuses.
 */
export async function lockFactorAccount(
  tx: ExomemSql,
  actor: FactorActor
): Promise<{ account: FactorAccount; session: ActorSession }> {
  if (actor.kind === "owner" && actor.reviewer) throw exomemErrors.entitlementDenied();
  const locked = await tx`
    /* exomem:factor-lock-tenant */
    SELECT tenant.id, tenant.owner_user_id, tenant.factors_pending_since, tenant.marketplace_reviewer_purpose,
           tenant.time_zone, tenant.email_scheme, tenant.theme_choice, tenant.webauthn_user_handle,
           owner.email::text AS email
    FROM exomem_tenants AS tenant
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
    WHERE tenant.id = ${actor.tenantId}::uuid
      AND tenant.status IN ('provisioning', 'active', 'suspended') AND tenant.deleted_at IS NULL
    FOR UPDATE OF tenant
  `;
  const tenant = locked.rows[0] as
    | {
        id: string;
        owner_user_id: string;
        factors_pending_since: Date | null;
        marketplace_reviewer_purpose: boolean;
        time_zone: string | null;
        email_scheme: ExomemEmailScheme | null;
        theme_choice: ExomemThemeChoice | null;
        webauthn_user_handle: Buffer | null;
        email: string;
      }
    | undefined;
  const invalid = actor.kind === "owner" ? exomemErrors.sessionInvalid() : exomemErrors.recoverySessionInvalid();
  if (!tenant) throw invalid;
  // Reviewer accounts cannot add factors (decision 2).
  if (tenant.marketplace_reviewer_purpose) throw exomemErrors.entitlementDenied();
  if (actor.kind === "owner" && tenant.owner_user_id !== actor.userId) throw invalid;

  const sessionRows =
    actor.kind === "owner"
      ? await tx`
          /* exomem:factor-read-owner-session */
          SELECT authenticated_at, auth_methods, factor_checked_at, sign_in_check_used_at, created_at
          FROM exomem_sessions
          WHERE id = ${actor.sessionId}::uuid AND tenant_id = ${tenant.id}::uuid
            AND user_id = ${tenant.owner_user_id}::uuid AND revoked_at IS NULL AND expires_at > now()
        `
      : await tx`
          /* exomem:factor-read-recovery-session */
          SELECT created_at AS authenticated_at, auth_methods, NULL::timestamptz AS factor_checked_at,
                 sign_in_check_used_at, created_at
          FROM exomem_recovery_sessions
          WHERE id = ${actor.recoverySessionId}::uuid AND tenant_id = ${tenant.id}::uuid
            AND revoked_at IS NULL AND expires_at > now()
        `;
  const sessionRow = sessionRows.rows[0] as
    | {
        authenticated_at: Date | null;
        auth_methods: AuthMethod[];
        factor_checked_at: Date | null;
        sign_in_check_used_at: Date | null;
        created_at: Date;
      }
    | undefined;
  if (!sessionRow) throw invalid;

  const factors = await tx`
    /* exomem:factor-read-account */
    SELECT
      (SELECT count(*)::int FROM exomem_passkeys AS passkey
        WHERE passkey.tenant_id = ${tenant.id}::uuid AND passkey.revoked_at IS NULL) AS active_passkeys,
      (EXISTS (SELECT 1 FROM exomem_passkeys AS passkey WHERE passkey.tenant_id = ${tenant.id}::uuid)
        OR EXISTS (SELECT 1 FROM exomem_totp_authenticators AS app
          WHERE app.tenant_id = ${tenant.id}::uuid AND app.confirmed_at IS NOT NULL)) AS held_before,
      (SELECT jsonb_build_object('id', app.id, 'confirmed', app.confirmed_at IS NOT NULL,
          'locked', app.locked_at IS NOT NULL)
        FROM exomem_totp_authenticators AS app
        WHERE app.tenant_id = ${tenant.id}::uuid AND app.removed_at IS NULL
          AND (app.confirmed_at IS NOT NULL OR app.expires_at > now())) AS app,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', code_key.id, 'kind', code_key.kind,
          'version', code_key.version) ORDER BY code_key.version)
        FROM exomem_code_keys AS code_key
        WHERE code_key.tenant_id = ${tenant.id}::uuid AND code_key.revoked_at IS NULL), '[]'::jsonb) AS code_keys
  `;
  const factorRow = factors.rows[0] as {
    active_passkeys: number;
    held_before: boolean;
    app: FactorAccount["app"];
    code_keys: FactorAccount["activeCodeKeys"];
  };
  const account: FactorAccount = {
    tenantId: tenant.id,
    ownerUserId: tenant.owner_user_id,
    email: tenant.email,
    timeZone: tenant.time_zone,
    emailScheme: tenant.email_scheme,
    themeChoice: tenant.theme_choice,
    webauthnUserHandle: tenant.webauthn_user_handle,
    pendingEnrolment: tenant.factors_pending_since !== null,
    activePasskeys: factorRow.active_passkeys,
    app: factorRow.app,
    hasFactor: factorRow.active_passkeys > 0 || factorRow.app?.confirmed === true,
    heldFactorBefore: factorRow.held_before,
    activeCodeKeys: factorRow.code_keys,
  };
  // A recovery session serves only an account pending enrolment; the first factor ends both.
  if (actor.kind === "recovery" && !account.pendingEnrolment) throw invalid;
  return {
    account,
    session: {
      authenticatedAt: sessionRow.authenticated_at,
      authMethods: sessionRow.auth_methods,
      factorCheckedAt: sessionRow.factor_checked_at,
      signInCheckUsedAt: sessionRow.sign_in_check_used_at,
      createdAt: sessionRow.created_at,
    },
  };
}

/**
 * What a change needs:
 * - `add_factor`: adding a passkey or an authenticator app.
 * - `remove_factor`: removing one.
 * - `code_key`: adding, replacing or revoking a code key.
 * - `email_change`: changing the account email.
 */
export type FactorChange = "add_factor" | "remove_factor" | "code_key" | "email_change";

/**
 * Applies decisions 7, 8 and 12 inside the change's transaction, after `lockFactorAccount`:
 *
 * - A recovery session only enrols a factor, with a mailbox proof, and a code-key signature
 *   when the account holds an active code key.
 * - On an account with a factor, an owner session needs a passkey or authenticator-app check
 *   within 15 minutes.
 * - On an account without one, the first factor and code-key changes use one mailbox proof
 *   (the session's own sign-in within 10 minutes or a passed email check), and an email change
 *   only a passed email check. The first factor of an account that never held one needs the switch.
 *
 * A proof is used in this transaction, so a refused change after it keeps it unused.
 */
export async function authorizeFactorChange(
  tx: ExomemSql,
  input: {
    actor: FactorActor;
    account: FactorAccount;
    session: ActorSession;
    change: FactorChange;
    factorsOn: boolean;
    now?: Date;
  }
): Promise<void> {
  const { actor, account, session, change } = input;
  const now = input.now ?? new Date();
  if (actor.kind === "recovery") {
    if (change !== "add_factor") throw exomemErrors.recoverySessionInvalid();
    if (account.activeCodeKeys.length > 0 && !session.authMethods.includes("code_key")) {
      throw exomemErrors.factorCheckRequired();
    }
    await spendMailboxProof(tx, actor, session, now, { freshOnly: false });
    return;
  }
  // The session trigger already refuses such a session; this keeps the answer readable.
  if (account.pendingEnrolment) throw exomemErrors.signInUnavailable();
  if (account.hasFactor) {
    requireRecentFactorCheck(account, session, now);
    return;
  }
  if (change === "remove_factor") throw exomemErrors.notFound();
  if (change === "add_factor" && !input.factorsOn && !account.heldFactorBefore) {
    throw exomemErrors.notFound();
  }
  await spendMailboxProof(tx, actor, session, now, { freshOnly: change === "email_change" });
}

/**
 * Decision 12's step-up: on an account with a passkey or a confirmed authenticator app, the owner
 * session checked one of them within 15 minutes. An account with neither passes.
 */
export function requireRecentFactorCheck(
  account: Pick<FactorAccount, "hasFactor">,
  session: Pick<ActorSession, "factorCheckedAt">,
  now: Date = new Date()
): void {
  if (!account.hasFactor) return;
  if (!session.factorCheckedAt || now.getTime() - session.factorCheckedAt.getTime() > FACTOR_CHECK_WINDOW_MS) {
    throw exomemErrors.factorCheckRequired();
  }
}

/**
 * Until when the session's own sign-in proves the mailbox (decision 8): an emailed-code, invitation
 * or recovery sign-in, for 10 minutes, until a change uses it. Null when it never did or is used.
 */
export function signInMailboxProofUntil(
  kind: FactorActor["kind"],
  session: Pick<ActorSession, "authenticatedAt" | "authMethods" | "signInCheckUsedAt">
): Date | null {
  if (session.signInCheckUsedAt !== null || session.authenticatedAt === null) return null;
  if (kind !== "recovery" && !session.authMethods.some((method) => method === "email_code" || method === "invitation")) return null;
  return new Date(session.authenticatedAt.getTime() + MAILBOX_PROOF_WINDOW_MS);
}

async function spendMailboxProof(
  tx: ExomemSql,
  actor: FactorActor,
  session: ActorSession,
  now: Date,
  options: { freshOnly: boolean }
): Promise<void> {
  const until = signInMailboxProofUntil(actor.kind, session);
  const signInProof = !options.freshOnly && until !== null && now.getTime() <= until.getTime();
  if (signInProof) {
    const used =
      actor.kind === "owner"
        ? await tx`
            /* exomem:use-sign-in-mailbox-proof */
            UPDATE exomem_sessions SET sign_in_check_used_at = now()
            WHERE id = ${actor.sessionId}::uuid AND sign_in_check_used_at IS NULL
            RETURNING id
          `
        : await tx`
            /* exomem:use-recovery-mailbox-proof */
            UPDATE exomem_recovery_sessions SET sign_in_check_used_at = now()
            WHERE id = ${actor.recoverySessionId}::uuid AND sign_in_check_used_at IS NULL
            RETURNING id
          `;
    if (used.rows.length === 1) return;
  }
  if (await takePassedEmailCheck(tx, actor, now)) return;
  throw exomemErrors.mailboxProofRequired();
}

/** Uses one passed, unused email check of this session from the last 10 minutes. */
export async function takePassedEmailCheck(tx: ExomemSql, actor: FactorActor, now: Date = new Date()): Promise<boolean> {
  const since = new Date(now.getTime() - MAILBOX_PROOF_WINDOW_MS);
  const ownerSession = actor.kind === "owner" ? actor.sessionId : null;
  const recoverySession = actor.kind === "recovery" ? actor.recoverySessionId : null;
  const { rows } = await tx`
    /* exomem:take-passed-email-check */
    UPDATE exomem_session_email_checks SET used_at = now()
    WHERE id = (
      SELECT id FROM exomem_session_email_checks
      WHERE (session_id = ${ownerSession}::uuid OR recovery_session_id = ${recoverySession}::uuid)
        AND passed_at > ${since} AND used_at IS NULL
      ORDER BY passed_at DESC
      LIMIT 1
      FOR UPDATE
    )
    RETURNING id
  `;
  return rows.length === 1;
}

/**
 * Records a verified factor on the owner session: the check time, and the method among its
 * methods, so the next change within 15 minutes needs no second prompt.
 */
export async function recordFactorCheck(tx: ExomemSql, sessionId: string, method: FactorMethod): Promise<void> {
  await tx`
    /* exomem:record-factor-check */
    UPDATE exomem_sessions
    SET factor_checked_at = now(),
        auth_methods = CASE WHEN ${method}::text = ANY (auth_methods) THEN auth_methods
          ELSE auth_methods || ${method}::text END
    WHERE id = ${sessionId}::uuid
  `;
}

/**
 * Ends the account's owner sessions except `sessionId`, with the app authorizations they approved
 * that no app has exchanged yet. Connected apps keep their grants and tokens. The caller holds the
 * tenant row, which a consent and a code exchange take first and then read the session or the code
 * again, so either one finishes before this change or sees it.
 */
async function keepOnlySession(tx: ExomemSql, tenantId: string, sessionId: string | null): Promise<void> {
  await tx`
    /* exomem:first-factor-end-other-sessions */
    UPDATE exomem_sessions SET revoked_at = now()
    WHERE tenant_id = ${tenantId}::uuid AND revoked_at IS NULL
      AND id IS DISTINCT FROM ${sessionId}::uuid
  `;
  // A code has no link to its session. The consent writes the code and consumes its transaction in
  // one database transaction, so the two share that transaction's time as well as client and PKCE.
  await tx`
    /* exomem:first-factor-end-other-authorizations */
    UPDATE exomem_oauth_authorization_codes AS code SET consumed_at = now()
    FROM exomem_oauth_grants AS oauth_grant
    WHERE oauth_grant.id = code.grant_id AND oauth_grant.tenant_id = ${tenantId}::uuid
      AND code.consumed_at IS NULL AND code.expires_at > now()
      AND NOT EXISTS (
        SELECT 1 FROM exomem_oauth_authorization_transactions AS consent
        WHERE consent.redeemed_session_id = ${sessionId}::uuid
          AND consent.client_id = code.client_id
          AND consent.pkce_challenge = code.pkce_challenge
          AND consent.consumed_at = code.created_at
      )
  `;
}

/**
 * After a new factor is stored. An owner session records the factor as a check. A recovery
 * session ends pending enrolment first, then is revoked and replaced by an owner session whose
 * methods name the factor (decision 7). Either way a first factor deletes a pending email change
 * from before it, so it cannot complete under the factor's protection without its check, and
 * leaves the account only the session that added it.
 */
export async function afterFactorAdded(
  tx: ExomemSql,
  input: { actor: FactorActor; account: FactorAccount; session: ActorSession; method: FactorMethod; ownerSession?: SessionMaterial }
): Promise<{ ownerSessionId: string } | null> {
  const { actor, account, method } = input;
  if (!account.hasFactor) {
    await tx`
      /* exomem:first-factor-drop-email-change */
      DELETE FROM exomem_email_changes WHERE tenant_id = ${account.tenantId}::uuid
    `;
    await keepOnlySession(tx, account.tenantId, actor.kind === "owner" ? actor.sessionId : null);
  }
  if (actor.kind === "owner") {
    await recordFactorCheck(tx, actor.sessionId, method);
    return null;
  }
  const material = input.ownerSession;
  if (!material) throw exomemErrors.invalidRequest();
  // Cleared before the insert: the session trigger refuses every owner session while it is set.
  await tx`
    /* exomem:end-pending-enrolment */
    UPDATE exomem_tenants SET factors_pending_since = NULL WHERE id = ${account.tenantId}::uuid
  `;
  await tx`
    /* exomem:revoke-recovery-session */
    UPDATE exomem_recovery_sessions SET revoked_at = now()
    WHERE id = ${actor.recoverySessionId}::uuid AND revoked_at IS NULL
  `;
  const methods = [...new Set<AuthMethod>([...input.session.authMethods, method])];
  const inserted = await tx`
    /* exomem:recovery-owner-session */
    INSERT INTO exomem_sessions (
      user_id, tenant_id, session_digest, csrf_digest, expires_at,
      authenticated_at, auth_methods, factor_checked_at, sign_in_check_used_at
    ) VALUES (
      ${account.ownerUserId}::uuid, ${account.tenantId}::uuid, ${material.sessionDigest}, ${material.csrfDigest},
      ${material.expiresAt.toISOString()}, now(), ${methods}::text[], now(), now()
    )
    RETURNING id
  `;
  return { ownerSessionId: inserted.rows[0]!.id as string };
}

/**
 * Takes one unit of the owner session's budget of 10 before a compare, in its own statement, so
 * parallel tries never compare more than the budget allows. A right answer gives it back. A
 * session that is gone or ended is invalid; one that spent its budget is spent.
 */
export async function takeSessionCheckUnit(execute: ExomemSql, sessionId: string): Promise<void> {
  const { rows } = await execute`
    /* exomem:take-session-check-unit */
    UPDATE exomem_sessions SET factor_check_misses = factor_check_misses + 1
    WHERE id = ${sessionId}::uuid AND revoked_at IS NULL AND expires_at > now()
      AND factor_check_misses < ${SESSION_CHECK_BUDGET}
    RETURNING id
  `;
  if (rows.length === 1) return;
  const { rows: live } = await execute`
    /* exomem:session-check-unit-live */
    SELECT id FROM exomem_sessions
    WHERE id = ${sessionId}::uuid AND revoked_at IS NULL AND expires_at > now()
  `;
  if (live.length !== 1) throw exomemErrors.sessionInvalid();
  throw exomemErrors.sessionChecksSpent();
}

export async function giveBackSessionCheckUnit(execute: ExomemSql, sessionId: string): Promise<void> {
  await execute`
    /* exomem:give-back-session-check-unit */
    UPDATE exomem_sessions SET factor_check_misses = factor_check_misses - 1
    WHERE id = ${sessionId}::uuid AND factor_check_misses > 0
  `;
}

/** Queues the owner's notice of a change in the change's own transaction (decision 12). */
export async function queueFactorNotice(
  tx: ExomemSql,
  account: Pick<FactorAccount, "tenantId" | "email" | "timeZone" | "emailScheme" | "themeChoice">,
  notice: { change: SignInFactorNoticeChange; factorName?: string | null; firstFactor?: boolean; dedupeKey: string }
): Promise<void> {
  await enqueueExomemEmail(tx, {
    kind: "sign_in_factor_notice",
    dedupeKey: `sign_in_factor_notice:${notice.dedupeKey}`,
    tenantId: account.tenantId,
    recipient: account.email,
    recipientTimeZone: account.timeZone,
    recipientEmailScheme: account.emailScheme,
    recipientThemeChoice: account.themeChoice,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    payload: {
      version: 1,
      tenantId: account.tenantId,
      change: notice.change,
      occurredAt: new Date().toISOString(),
      factorName: notice.factorName ?? null,
      firstFactor: notice.firstFactor === true,
    },
  });
}

/** Proves a factor of the account inside an owner-session insert's transaction (the second step). */
export type OwnerFactorCheck = (tx: ExomemSql, tenantId: string) => Promise<FactorMethod>;

/**
 * The methods of an owner session that a sign-in by `base` may insert for this tenant, which the
 * caller holds `FOR UPDATE`. Pending enrolment refuses. An account with a factor needs `check`:
 * without it this throws `SecondStepRequired`, so the caller opens the second step instead.
 */
export async function ownerSessionMethods(
  tx: ExomemSql,
  tenantId: string,
  base: Extract<AuthMethod, "email_code" | "invitation">,
  check?: OwnerFactorCheck
): Promise<AuthMethod[]> {
  const state = await readOwnerFactorState(tx, tenantId);
  if (!state) return [base];
  // Only an invitation holder reaches this, and the spec asks the page to say what finishes recovery.
  if (state.pending) throw exomemErrors.recoveryUnfinished();
  if (!state.hasFactor) return [base];
  if (!check) throw new SecondStepRequired(tenantId);
  return [base, await check(tx, tenantId)];
}
