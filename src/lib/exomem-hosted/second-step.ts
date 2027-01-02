/**
 * The second step (decision 2, tasks 3.1-3.3): after a right emailed code on an account with a
 * factor, a pending sign-in bound to an HTTP-only cookie, living 10 minutes with five tries. A
 * passkey, with or without user verification, or an authenticator-app code completes it and
 * creates the owner session. A pending sign-in that an invitation opened admits the invitation in
 * the transaction that completes the step.
 */

import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { acceptAppCode, tryAppCode } from "./authenticator-app";
import { executeExomemSql, SIGN_IN_PENDING_TTL_MS, withExomemTransaction, type ExomemSql } from "./db";
import { exomemErrors } from "./errors";
import { emitAccessEvent } from "./http";
import { EXOMEM_RATE_LIMITS, giveBackExomemRateLimit, takeExomemRateLimit } from "./rate-limit";
import { recordBrowserSignIn, type SigningInBrowser } from "./recorded-browsers";
import { mintSessionMaterial, type SessionMaterial } from "./sessions";
import { knownSignInDevice } from "./sign-in-device";
import { commitCounterRefusal, withPasskeyAssertion } from "./passkeys";
import { keysSideRecords, type KeysSideRecords } from "./ceremony-proof";
import { readStepReset, type StepResetView } from "./sign-in-reset";
import type { FactorMethod, OwnerFactorCheck } from "./sign-in-factor-state";
import type { SignInFactorSettings, TotpSeedKeyRing } from "./sign-in-factor-settings";

/** Tries a pending sign-in allows across its passkey, app and recovery attempts. */
export const SIGN_IN_PENDING_MAX_TRIES = 5;

type PendingRow = { id: string; tenant_id: string; form_nonce: string | null; invite_digest: Buffer | null };

/** What the second-step page shows: the factors it may offer, and nothing about tries. */
export type SecondStepView = {
  passkey: boolean;
  authenticatorApp: "active" | "locked" | null;
  recoveryCode: boolean;
  invitation: boolean;
  expiresAt: string;
  /** The sign-in reset's state on this step (add-sign-in-reset decision 1). */
  reset: StepResetView;
};

export async function readSecondStep(
  pendingDigest: Buffer,
  resetOn = false,
  records: KeysSideRecords = keysSideRecords
): Promise<SecondStepView> {
  const { rows } = await executeExomemSql`
    /* exomem:read-second-step */
    SELECT pending.tenant_id, pending.expires_at, pending.invite_digest IS NOT NULL AS invitation,
      EXISTS (SELECT 1 FROM exomem_passkeys AS passkey
        WHERE passkey.tenant_id = pending.tenant_id AND passkey.revoked_at IS NULL) AS passkey,
      (SELECT CASE WHEN app.locked_at IS NULL THEN 'active' ELSE 'locked' END FROM exomem_totp_authenticators AS app
        WHERE app.tenant_id = pending.tenant_id AND app.removed_at IS NULL AND app.confirmed_at IS NOT NULL) AS app,
      EXISTS (SELECT 1 FROM exomem_code_keys AS code_key
        WHERE code_key.tenant_id = pending.tenant_id AND code_key.revoked_at IS NULL) AS recovery_code
    FROM exomem_sign_in_pending AS pending
    WHERE pending.secret_digest = ${pendingDigest} AND pending.expires_at > now()
  `;
  const row = rows[0] as
    | { tenant_id: string; expires_at: Date; invitation: boolean; passkey: boolean; app: "active" | "locked" | null; recovery_code: boolean }
    | undefined;
  if (!row) throw exomemErrors.secondStepInvalid();
  return {
    passkey: row.passkey,
    authenticatorApp: row.app,
    recoveryCode: row.recovery_code,
    invitation: row.invitation,
    expiresAt: row.expires_at.toISOString(),
    // An invitation's pending proves no emailed code, so a reset can neither start nor finish
    // on it — its step shows no reset offers at all.
    reset: row.invitation
      ? { kind: "none" }
      : await readStepReset(executeExomemSql, row.tenant_id, resetOn, records),
  };
}

/** The pending sign-in's tenant and ID, without counting a try: for the passkey options route. */
export async function findPendingSignIn(pendingDigest: Buffer): Promise<{ pendingId: string; tenantId: string }> {
  const { rows } = await executeExomemSql`
    /* exomem:find-second-step */
    SELECT id, tenant_id FROM exomem_sign_in_pending
    WHERE secret_digest = ${pendingDigest} AND expires_at > now() AND tries < ${SIGN_IN_PENDING_MAX_TRIES}
  `;
  const row = rows[0] as { id: string; tenant_id: string } | undefined;
  if (!row) throw exomemErrors.secondStepInvalid();
  return { pendingId: row.id, tenantId: row.tenant_id };
}

/**
 * Counts one try against the pending sign-in before its compare, in a committed statement of its
 * own, so parallel tries never pass five and a rollback never forgives one.
 */
export async function countPendingTry(pendingDigest: Buffer): Promise<PendingRow> {
  const { rows } = await executeExomemSql`
    /* exomem:count-second-step-try */
    UPDATE exomem_sign_in_pending SET tries = tries + 1
    WHERE secret_digest = ${pendingDigest} AND expires_at > now() AND tries < ${SIGN_IN_PENDING_MAX_TRIES}
    RETURNING id, tenant_id, form_nonce, invite_digest
  `;
  const row = rows[0] as PendingRow | undefined;
  if (!row) {
    emitAccessEvent({ event: "access.second_step.refused", outcome: "denied", stage: "no_pending" });
    throw exomemErrors.secondStepInvalid();
  }
  return row;
}

/** Ends the pending sign-in in the completing transaction; a recovery or expiry in between refuses. */
async function consumePending(tx: ExomemSql, pending: PendingRow): Promise<void> {
  const { rows } = await tx`
    /* exomem:consume-second-step */
    DELETE FROM exomem_sign_in_pending
    WHERE id = ${pending.id}::uuid AND tenant_id = ${pending.tenant_id}::uuid AND expires_at > now()
    RETURNING id
  `;
  if (rows.length !== 1) throw exomemErrors.secondStepInvalid();
}

/** Locks the tenant row `FOR UPDATE` first (decision 13), before any factor read or session insert. */
async function lockPendingTenant(tx: ExomemSql, tenantId: string): Promise<string> {
  const { rows } = await tx`
    /* exomem:second-step-lock-tenant */
    SELECT owner_user_id FROM exomem_tenants
    WHERE id = ${tenantId}::uuid AND status IN ('provisioning', 'active', 'suspended') AND deleted_at IS NULL
    FOR UPDATE
  `;
  const row = rows[0] as { owner_user_id: string } | undefined;
  if (!row) throw exomemErrors.secondStepInvalid();
  return row.owner_user_id;
}

async function insertSecondStepSession(
  tx: ExomemSql,
  input: { tenantId: string; ownerUserId: string; method: FactorMethod; material: SessionMaterial }
): Promise<string> {
  const { rows } = await tx`
    /* exomem:second-step-session */
    INSERT INTO exomem_sessions (
      user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods, factor_checked_at
    ) VALUES (
      ${input.ownerUserId}::uuid, ${input.tenantId}::uuid, ${input.material.sessionDigest}, ${input.material.csrfDigest},
      ${input.material.expiresAt.toISOString()}, now(), ${["email_code", input.method]}::text[], now()
    )
    RETURNING id
  `;
  return rows[0]!.id as string;
}

/** The invitation admission the route supplies, run with the step's factor check inside it. */
export type AdmitWithFactorCheck<Admitted> = (input: {
  inviteDigest: Buffer;
  formNonce: string | null;
  ownerFactorCheck: OwnerFactorCheck;
}) => Promise<Admitted | null>;

export type SecondStepCompleted<Admitted> =
  | { kind: "session"; tenantId: string; session: SessionMaterial & { sessionId: string }; formNonce: string | null }
  | { kind: "invitation"; tenantId: string; admitted: Admitted; formNonce: string | null };

/**
 * Runs the step's completion: an invitation's admission with `check` inside it, or the owner
 * session after `check`, both in one transaction that holds the tenant row first.
 */
async function complete<Admitted extends { tenantId: string }>(
  pending: PendingRow,
  method: FactorMethod,
  check: (tx: ExomemSql) => Promise<void>,
  admit: AdmitWithFactorCheck<Admitted>,
  browser: SigningInBrowser
): Promise<SecondStepCompleted<Admitted>> {
  if (pending.invite_digest) {
    const admitted = await admit({
      inviteDigest: pending.invite_digest,
      formNonce: pending.form_nonce,
      ownerFactorCheck: async (tx, tenantId) => {
        // The factor proves the pending sign-in's own account; an admission for another tenant
        // must not let this step's check stand in for it.
        if (tenantId !== pending.tenant_id) throw exomemErrors.secondStepInvalid();
        await check(tx);
        await consumePending(tx, pending);
        return method;
      },
    });
    if (!admitted) throw exomemErrors.secondStepInvalid();
    return { kind: "invitation", tenantId: admitted.tenantId, admitted, formNonce: pending.form_nonce };
  }
  const material = mintSessionMaterial();
  const sessionId = await withExomemTransaction(async (tx) => {
    const ownerUserId = await lockPendingTenant(tx, pending.tenant_id);
    await check(tx);
    await consumePending(tx, pending);
    const inserted = await insertSecondStepSession(tx, { tenantId: pending.tenant_id, ownerUserId, method, material });
    await recordBrowserSignIn(tx, { tenantId: pending.tenant_id, browser });
    return inserted;
  });
  return { kind: "session", tenantId: pending.tenant_id, session: { ...material, sessionId }, formNonce: pending.form_nonce };
}

/** Completes the step with a passkey; user verification is preferred, not required (decision 3). */
export async function completeSecondStepWithPasskey<Admitted extends { tenantId: string }>(
  pendingDigest: Buffer,
  response: AuthenticationResponseJSON,
  settings: SignInFactorSettings,
  admit: AdmitWithFactorCheck<Admitted>,
  browser: SigningInBrowser
): Promise<SecondStepCompleted<Admitted>> {
  const pending = await countPendingTry(pendingDigest);
  const assertion = {
    response,
    purpose: "second_step" as const,
    binding: `pending:${pending.id}`,
    tenantId: pending.tenant_id,
    requireUserVerification: false,
    settings,
  };
  try {
    const completed = await complete(
      pending,
      "passkey",
      (tx) => withPasskeyAssertion(assertion, async () => undefined, { inTransaction: tx }),
      admit,
      browser
    );
    emitAccessEvent({ event: "access.second_step.passed", outcome: "succeeded", tenantId: completed.tenantId, reason: "passkey" });
    return completed;
  } catch (error) {
    // A backwards counter's marker and notice could not live inside the completing transaction:
    // they commit now that it has rolled back.
    const refusal = (await commitCounterRefusal(error)) ? exomemErrors.factorRefused() : error;
    emitAccessEvent({ event: "access.second_step.refused", outcome: "denied", tenantId: pending.tenant_id, reason: "passkey" });
    throw refusal;
  }
}

/** Thrown inside the completing transaction on a wrong app code, so it rolls back. */
class AppCodeMissed extends Error {}

type CodeFailureBudget = [{ scope: string; limit: number; windowSeconds: number }, string];

/**
 * Takes the emailed code's miss budgets for an app or recovery-code try (decisions 5 and 7): the
 * known browser's own while it has room, else the account's and the network address's. Returns
 * the give-back for a right answer, or null when a budget is spent. The operator's unlock clears
 * these same budgets.
 */
export async function takeOwnerCodeBudgets(input: {
  tenantId: string;
  deviceCookie: string | null;
  network: string;
}): Promise<(() => Promise<void>) | null> {
  const taken: CodeFailureBudget[] = [];
  const giveBack = async () => {
    for (const [rule, key] of taken) await giveBackExomemRateLimit(rule, key);
  };
  const device = knownSignInDevice(input.deviceCookie, input.tenantId);
  if (device && (await takeExomemRateLimit(EXOMEM_RATE_LIMITS.signInCodeFailureDevice, device))) {
    taken.push([EXOMEM_RATE_LIMITS.signInCodeFailureDevice, device]);
    return giveBack;
  }
  const budgets: CodeFailureBudget[] = [
    [EXOMEM_RATE_LIMITS.signInCodeFailureAccount, input.tenantId],
    [EXOMEM_RATE_LIMITS.signInCodeFailureNetwork, input.network],
  ];
  for (const budget of budgets) {
    if (!(await takeExomemRateLimit(...budget))) {
      await giveBack();
      return null;
    }
    taken.push(budget);
  }
  return giveBack;
}

/** Completes the step with an authenticator-app code, drawing the code-miss budgets first. */
export async function completeSecondStepWithApp<Admitted extends { tenantId: string }>(
  pendingDigest: Buffer,
  input: { code: string; browser: SigningInBrowser; network: string },
  ring: TotpSeedKeyRing,
  admit: AdmitWithFactorCheck<Admitted>
): Promise<SecondStepCompleted<Admitted>> {
  const pending = await countPendingTry(pendingDigest);
  const giveBack = await takeOwnerCodeBudgets({ tenantId: pending.tenant_id, deviceCookie: input.browser.deviceCookie, network: input.network });
  if (!giveBack) {
    // The pending sign-in still has tries left; the spent budget is a wait, not a new sign-in.
    emitAccessEvent({ event: "access.second_step.refused", outcome: "denied", tenantId: pending.tenant_id, stage: "budget" });
    throw exomemErrors.rateLimited();
  }
  let completed: SecondStepCompleted<Admitted> | null = null;
  const matched = await tryAppCode(pending.tenant_id, async () => {
    try {
      completed = await complete(
        pending,
        "totp",
        async (tx) => {
          if (!(await acceptAppCode(tx, { tenantId: pending.tenant_id, code: input.code, ring }))) throw new AppCodeMissed();
        },
        admit,
        input.browser
      );
      return true;
    } catch (error) {
      if (error instanceof AppCodeMissed) return false;
      throw error;
    }
  });
  if (!matched || !completed) {
    emitAccessEvent({ event: "access.second_step.refused", outcome: "denied", tenantId: pending.tenant_id, reason: "totp" });
    throw exomemErrors.factorRefused();
  }
  // A right code costs nothing: its units go back.
  await giveBack();
  const done = completed as SecondStepCompleted<Admitted>;
  emitAccessEvent({ event: "access.second_step.passed", outcome: "succeeded", tenantId: done.tenantId, reason: "totp" });
  return done;
}

/**
 * Opens the second step for an invitation that an existing owner with a factor redeems: the
 * invitation stays unused until the step completes. Returns the cookie's secret.
 */
export async function openInvitationSecondStep(input: {
  tenantId: string;
  inviteDigest: Buffer;
  formNonce: string | null;
  pendingDigest: Buffer;
}): Promise<void> {
  await executeExomemSql`
    /* exomem:open-invitation-second-step */
    INSERT INTO exomem_sign_in_pending (secret_digest, tenant_id, form_nonce, invite_digest, expires_at)
    VALUES (${input.pendingDigest}, ${input.tenantId}::uuid, ${input.formNonce}, ${input.inviteDigest},
            now() + ${SIGN_IN_PENDING_TTL_MS} * interval '1 millisecond')
  `;
}
