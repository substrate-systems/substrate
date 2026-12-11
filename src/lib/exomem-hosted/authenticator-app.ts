/**
 * The authenticator app (decision 5, migration 0114): enrolment, confirmation, the code check in a
 * session and at the second step, the lock after 100 consecutive misses, and removal. The secret
 * is sealed with the key ring and opened only to compare a code.
 */

import { randomUUID } from "node:crypto";
import type { CodeKeyInput } from "./ceremony-proof";
import { insertCodeKey } from "./code-keys";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { exomemErrors } from "./errors";
import { emitAccessEvent } from "./http";
import { mintSessionMaterial, type SessionMaterial } from "./sessions";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import {
  afterFactorAdded,
  authorizeFactorChange,
  AUTHENTICATOR_LOCK_AFTER_MISSES,
  giveBackSessionCheckUnit,
  lockFactorAccount,
  queueFactorNotice,
  recordFactorCheck,
  takeSessionCheckUnit,
  type FactorAccount,
  type FactorActor,
} from "./sign-in-factor-state";
import type { SignInFactorSettings, TotpSeedKeyRing } from "./sign-in-factor-settings";
import {
  consecutiveTotpCodeMatches,
  matchingTotpStep,
  mintTotpSecret,
  openTotpSecret,
  sealTotpSecret,
  totpEnrolmentUri,
  type TotpEnvelope,
} from "./totp";

const UNCONFIRMED_APP_TTL_MS = 10 * 60 * 1000;
const APP_NAME = "Authenticator app";

export type AuthenticatorAppView = {
  id: string;
  state: "unconfirmed" | "active" | "locked";
  createdAt: string;
  confirmedAt: string | null;
};

export async function readAuthenticatorApp(execute: ExomemSql, tenantId: string): Promise<AuthenticatorAppView | null> {
  const { rows } = await execute`
    /* exomem:read-authenticator-app */
    SELECT id, created_at, confirmed_at, locked_at FROM exomem_totp_authenticators
    WHERE tenant_id = ${tenantId}::uuid AND removed_at IS NULL
      AND (confirmed_at IS NOT NULL OR expires_at > now())
  `;
  const row = rows[0] as { id: string; created_at: Date; confirmed_at: Date | null; locked_at: Date | null } | undefined;
  if (!row) return null;
  return {
    id: row.id,
    state: !row.confirmed_at ? "unconfirmed" : row.locked_at ? "locked" : "active",
    createdAt: row.created_at.toISOString(),
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
  };
}

/**
 * Starts an enrolment: a new unconfirmed app with its sealed secret, replacing an earlier
 * unconfirmed one. The proof is asked at confirmation, when the app becomes a factor; a secret
 * that is never confirmed grants nothing and is pruned after 10 minutes.
 */
export async function enrolAuthenticatorApp(
  actor: FactorActor,
  settings: SignInFactorSettings,
  ring: TotpSeedKeyRing
): Promise<{ authenticatorId: string; uri: string; secretText: string; expiresAt: string }> {
  return withExomemTransaction(async (tx) => {
    // The tenant row FOR UPDATE first: the app's own insert trigger takes it too, and a session
    // insert waiting in between would otherwise deadlock with this transaction.
    const { account } = await lockFactorAccount(tx, actor);
    if (account.app?.confirmed) throw exomemErrors.factorLimitReached();
    if (actor.kind === "owner" && !settings.factorsOn && !account.hasFactor && !account.heldFactorBefore) {
      throw exomemErrors.notFound();
    }
    // An unconfirmed app, expired or not, holds the one active slot until it goes.
    await tx`
      /* exomem:drop-unconfirmed-authenticator-app */
      DELETE FROM exomem_totp_authenticators
      WHERE tenant_id = ${account.tenantId}::uuid AND removed_at IS NULL AND confirmed_at IS NULL
    `;
    const authenticatorId = randomUUID();
    const secret = mintTotpSecret();
    const envelope = sealTotpSecret(secret, { tenantId: account.tenantId, authenticatorId }, ring);
    const expiresAt = new Date(Date.now() + UNCONFIRMED_APP_TTL_MS);
    await tx`
      /* exomem:insert-unconfirmed-authenticator-app */
      INSERT INTO exomem_totp_authenticators (id, tenant_id, secret_envelope, expires_at)
      VALUES (${authenticatorId}::uuid, ${account.tenantId}::uuid, ${JSON.stringify(envelope)}::jsonb, ${expiresAt.toISOString()})
    `;
    const { uri, secretText } = totpEnrolmentUri(secret, account.email);
    return { authenticatorId, uri, secretText, expiresAt: expiresAt.toISOString() };
  });
}

/**
 * Confirms the enrolment with a code from the app, which makes the app a factor. A wrong code
 * spends no budget: whoever can confirm already holds the secret the code comes from.
 */
export async function confirmAuthenticatorApp(
  actor: FactorActor,
  input: { code: string; authenticatorId: string; recoveryCodeKey: CodeKeyInput | null },
  settings: SignInFactorSettings,
  ring: TotpSeedKeyRing
): Promise<{ ownerSession: (SessionMaterial & { sessionId: string }) | null }> {
  const material = actor.kind === "recovery" ? mintSessionMaterial() : undefined;
  const outcome = await withExomemTransaction(async (tx) => {
    // The tenant row FOR UPDATE first (decision 13): the confirm's trigger and a recovery's session
    // insert both need it, so taking it here keeps every such transaction in one order.
    const { account, session } = await lockFactorAccount(tx, actor);
    const { rows } = await tx`
      /* exomem:read-unconfirmed-authenticator-app */
      SELECT id, secret_envelope FROM exomem_totp_authenticators
      WHERE tenant_id = ${account.tenantId}::uuid AND removed_at IS NULL
        AND confirmed_at IS NULL AND expires_at > now()
    `;
    const app = rows[0] as { id: string; secret_envelope: TotpEnvelope } | undefined;
    // The confirm is bound to the enrolment it names: a code against a newer enrolment's secret
    // must not confirm the app another enrolment left open.
    if (!app || app.id !== input.authenticatorId) throw exomemErrors.ceremonyExpired();
    await authorizeFactorChange(tx, { actor, account, session, change: "add_factor", factorsOn: settings.factorsOn });
    const secret = openTotpSecret(app.secret_envelope, { tenantId: account.tenantId, authenticatorId: app.id }, ring);
    const step = matchingTotpStep({ secret, code: input.code, afterStep: null });
    if (step === null) throw exomemErrors.factorRefused();
    if (!account.hasFactor && !account.activeCodeKeys.some((key) => key.kind === "recovery")) {
      if (!input.recoveryCodeKey || input.recoveryCodeKey.kind !== "recovery") throw exomemErrors.recoveryCodeRequired();
      await insertCodeKey(tx, account.tenantId, input.recoveryCodeKey);
    }
    await tx`
      /* exomem:confirm-authenticator-app */
      UPDATE exomem_totp_authenticators
      SET confirmed_at = now(), expires_at = NULL, last_accepted_step = ${step}
      WHERE id = ${app.id}::uuid
    `;
    const finished = await afterFactorAdded(tx, { actor, account, session, method: "totp", ownerSession: material });
    await queueFactorNotice(tx, account, {
      change: "app_added",
      factorName: APP_NAME,
      firstFactor: !account.hasFactor && !account.pendingEnrolment,
      dedupeKey: `app_added:${app.id}`,
    });
    return { ownerSessionId: finished?.ownerSessionId ?? null, tenantId: account.tenantId };
  });
  emitAccessEvent({ event: "access.factor.added", outcome: "succeeded", tenantId: outcome.tenantId, reason: "totp" });
  return { ownerSession: material && outcome.ownerSessionId ? { ...material, sessionId: outcome.ownerSessionId } : null };
}

/**
 * Counts one try against the confirmed app before its compare, in a committed statement of its
 * own, so a rollback or a crash never forgives a miss. Refuses a locked app.
 */
async function countAppTry(tenantId: string): Promise<number> {
  const { rows } = await executeExomemSql`
    /* exomem:count-authenticator-app-try */
    UPDATE exomem_totp_authenticators SET consecutive_misses = consecutive_misses + 1
    WHERE tenant_id = ${tenantId}::uuid AND removed_at IS NULL AND confirmed_at IS NOT NULL
      AND locked_at IS NULL
    RETURNING consecutive_misses
  `;
  const counted = rows[0] as { consecutive_misses: number } | undefined;
  if (counted) return counted.consecutive_misses;
  const app = await readAuthenticatorApp(executeExomemSql, tenantId);
  throw app?.state === "locked" ? exomemErrors.authenticatorLocked() : exomemErrors.notFound();
}

/**
 * After a miss outside a tenant-lock ceremony: locks the app once its consecutive misses reach
 * the limit, through `lockAppAtLimit`, in a transaction of its own.
 */
async function lockAfterMisses(tenantId: string): Promise<void> {
  await withExomemTransaction(async (tx) => {
    // The tenant row first, the order every lock ceremony takes: holding the app's row while the
    // notice waits on the tenant's would deadlock against a ceremony counting its own try.
    await tx`
      /* exomem:lock-authenticator-app-tenant */
      SELECT id FROM exomem_tenants WHERE id = ${tenantId}::uuid FOR UPDATE
    `;
    await lockAppAtLimit(tx, tenantId);
  });
}

/**
 * Locks the app once its consecutive misses reach the limit, and queues the owner's notice, in the
 * caller's transaction, which holds the tenant row. Only the try that locks it sends the notice.
 */
async function lockAppAtLimit(tx: ExomemSql, tenantId: string): Promise<void> {
  const { rows } = await tx`
    /* exomem:lock-authenticator-app */
    UPDATE exomem_totp_authenticators AS app SET locked_at = now()
    FROM exomem_tenants AS tenant
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id
    WHERE app.tenant_id = ${tenantId}::uuid AND tenant.id = app.tenant_id AND app.removed_at IS NULL
      AND app.confirmed_at IS NOT NULL AND app.locked_at IS NULL
      AND app.consecutive_misses >= ${AUTHENTICATOR_LOCK_AFTER_MISSES}
    RETURNING app.id, owner.email::text AS email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice
  `;
  const locked = rows[0] as
    | { id: string; email: string; time_zone: string | null; email_scheme: ExomemEmailScheme | null; theme_choice: ExomemThemeChoice | null }
    | undefined;
  if (!locked) return;
  await queueFactorNotice(
    tx,
    { tenantId, email: locked.email, timeZone: locked.time_zone, emailScheme: locked.email_scheme, themeChoice: locked.theme_choice },
    { change: "app_locked", factorName: APP_NAME, dedupeKey: `app_locked:${locked.id}:${Date.now()}` }
  );
  emitAccessEvent({ event: "access.factor.locked", outcome: "denied", tenantId });
}

/**
 * Compares a code with the confirmed app inside the caller's transaction. A match commits the
 * step above the last accepted one, which stops a replay, and clears the miss count.
 */
export async function acceptAppCode(
  tx: ExomemSql,
  input: { tenantId: string; code: string; ring: TotpSeedKeyRing; whenLocked?: boolean }
): Promise<boolean> {
  const { rows } = await tx`
    /* exomem:read-authenticator-app-for-check */
    SELECT id, secret_envelope, last_accepted_step FROM exomem_totp_authenticators
    WHERE tenant_id = ${input.tenantId}::uuid AND removed_at IS NULL AND confirmed_at IS NOT NULL
      AND (${input.whenLocked === true}::boolean OR locked_at IS NULL)
    FOR UPDATE
  `;
  const app = rows[0] as { id: string; secret_envelope: TotpEnvelope; last_accepted_step: string | null } | undefined;
  if (!app) return false;
  const secret = openTotpSecret(app.secret_envelope, { tenantId: input.tenantId, authenticatorId: app.id }, input.ring);
  const afterStep = app.last_accepted_step === null ? null : Number(app.last_accepted_step);
  const step = matchingTotpStep({ secret, code: input.code, afterStep });
  if (step === null) return false;
  await tx`
    /* exomem:accept-authenticator-app-code */
    UPDATE exomem_totp_authenticators SET last_accepted_step = ${step}, consecutive_misses = 0
    WHERE id = ${app.id}::uuid
  `;
  return true;
}

/**
 * Two consecutive app codes in one ask, for the reset's cancel page (add-sign-in-reset decision
 * 4): the first matches a step as `acceptAppCode` does, and the second must be exactly the next
 * step — no window — so a guesser's hit chance is the square of one code's. Both steps are used
 * up under the replay rule: the accepted step commits as `step + 1`. The pair is checked inside
 * the caller's transaction, so a miss on either commits nothing.
 */
export async function acceptConsecutiveAppCodes(
  tx: ExomemSql,
  input: { tenantId: string; code: string; nextCode: string; ring: TotpSeedKeyRing; whenLocked?: boolean }
): Promise<boolean> {
  const { rows } = await tx`
    /* exomem:read-authenticator-app-for-pair-check */
    SELECT id, secret_envelope, last_accepted_step FROM exomem_totp_authenticators
    WHERE tenant_id = ${input.tenantId}::uuid AND removed_at IS NULL AND confirmed_at IS NOT NULL
      AND (${input.whenLocked === true}::boolean OR locked_at IS NULL)
    FOR UPDATE
  `;
  const app = rows[0] as { id: string; secret_envelope: TotpEnvelope; last_accepted_step: string | null } | undefined;
  if (!app) return false;
  const secret = openTotpSecret(app.secret_envelope, { tenantId: input.tenantId, authenticatorId: app.id }, input.ring);
  const afterStep = app.last_accepted_step === null ? null : Number(app.last_accepted_step);
  const step = matchingTotpStep({ secret, code: input.code, afterStep });
  if (step === null || !consecutiveTotpCodeMatches(secret, input.nextCode, step + 1)) return false;
  await tx`
    /* exomem:accept-authenticator-app-code-pair */
    UPDATE exomem_totp_authenticators SET last_accepted_step = ${step + 1}, consecutive_misses = 0
    WHERE id = ${app.id}::uuid
  `;
  return true;
}

/**
 * Lifts the app's lock and clears its misses, in the caller's transaction: a tenant-lock ceremony
 * calls it after two consecutive codes passed. The reset's cancel page never does — it grants
 * nothing.
 */
export async function clearAppLock(tx: ExomemSql, tenantId: string): Promise<void> {
  await tx`
    /* exomem:clear-authenticator-app-lock */
    UPDATE exomem_totp_authenticators SET locked_at = NULL, consecutive_misses = 0
    WHERE tenant_id = ${tenantId}::uuid AND removed_at IS NULL AND confirmed_at IS NOT NULL
  `;
}

/**
 * The unlocked first pass of the reset's app-pair proof (add-sign-in-reset decision 4): the same
 * compare `acceptConsecutiveAppCodes` makes, against the stored secret without taking the app's
 * row or any other lock, so a wrong pair never touches them. A match then goes through
 * `acceptConsecutiveAppCodes` inside the cancel's transaction, which rechecks the pair and the
 * replay step under the app's own `FOR UPDATE` before it commits the spend.
 */
export async function compareConsecutiveAppCodes(
  input: { tenantId: string; code: string; nextCode: string; ring: TotpSeedKeyRing; whenLocked?: boolean }
): Promise<boolean> {
  const { rows } = await executeExomemSql`
    /* exomem:compare-authenticator-app-pair */
    SELECT id, secret_envelope, last_accepted_step FROM exomem_totp_authenticators
    WHERE tenant_id = ${input.tenantId}::uuid AND removed_at IS NULL AND confirmed_at IS NOT NULL
      AND (${input.whenLocked === true}::boolean OR locked_at IS NULL)
  `;
  const app = rows[0] as { id: string; secret_envelope: TotpEnvelope; last_accepted_step: string | null } | undefined;
  if (!app) return false;
  const secret = openTotpSecret(app.secret_envelope, { tenantId: input.tenantId, authenticatorId: app.id }, input.ring);
  const afterStep = app.last_accepted_step === null ? null : Number(app.last_accepted_step);
  const step = matchingTotpStep({ secret, code: input.code, afterStep });
  return step !== null && consecutiveTotpCodeMatches(secret, input.nextCode, step + 1);
}

/**
 * One app code try with its counts around it: the app's consecutive misses, counted before the
 * compare, and the caller's own budget. `compare` runs the compare and what a match grants in one
 * transaction; it returns false on a miss.
 */
export async function tryAppCode(tenantId: string, compare: () => Promise<boolean>): Promise<boolean> {
  await countAppTry(tenantId);
  const matched = await compare();
  if (!matched) await lockAfterMisses(tenantId);
  return matched;
}

/**
 * One app code try inside a tenant-lock ceremony's transaction, which holds the tenant row: the
 * try counts, the code is compared, and a miss that reaches the limit locks the app, all in that
 * transaction. The caller commits it whatever the answer, so no miss is ever forgiven; a count
 * on a second connection would wait on the rows this transaction holds.
 */
export async function tryAppCodeInTransaction(
  tx: ExomemSql,
  input: { tenantId: string; code: string; ring: TotpSeedKeyRing }
): Promise<"matched" | "missed" | "locked"> {
  const { rows } = await tx`
    /* exomem:count-authenticator-app-try-in-ceremony */
    UPDATE exomem_totp_authenticators SET consecutive_misses = consecutive_misses + 1
    WHERE tenant_id = ${input.tenantId}::uuid AND removed_at IS NULL AND confirmed_at IS NOT NULL
      AND locked_at IS NULL
    RETURNING consecutive_misses
  `;
  const counted = rows[0] as { consecutive_misses: number } | undefined;
  if (!counted) return "locked";
  if (await acceptAppCode(tx, input)) return "matched";
  if (counted.consecutive_misses < AUTHENTICATOR_LOCK_AFTER_MISSES) return "missed";
  await lockAppAtLimit(tx, input.tenantId);
  return "locked";
}

/**
 * The app as the factor check of an owner session (decision 12): one unit of the session's budget
 * of 10 taken before the compare and given back on a match, then the check time recorded.
 */
export async function checkAppInSession(actor: FactorActor, code: string, ring: TotpSeedKeyRing): Promise<void> {
  if (actor.kind !== "owner") throw exomemErrors.recoverySessionInvalid();
  await takeSessionCheckUnit(executeExomemSql, actor.sessionId);
  const matched = await tryAppCode(actor.tenantId, () =>
    withExomemTransaction(async (tx) => {
      await lockFactorAccount(tx, actor);
      if (!(await acceptAppCode(tx, { tenantId: actor.tenantId, code, ring }))) return false;
      await recordFactorCheck(tx, actor.sessionId, "totp");
      await giveBackSessionCheckUnit(tx, actor.sessionId);
      return true;
    })
  );
  if (!matched) throw exomemErrors.factorRefused();
}

/** Cancels an unconfirmed enrolment; the caller holds the account lock. */
export async function cancelAppEnrolment(tx: ExomemSql, appId: string): Promise<void> {
  await tx`
    /* exomem:cancel-authenticator-app */
    DELETE FROM exomem_totp_authenticators WHERE id = ${appId}::uuid AND confirmed_at IS NULL
  `;
}

/** Removes a confirmed app and queues its notice; the caller holds the lock and authorized it. */
export async function removeConfirmedApp(tx: ExomemSql, account: FactorAccount, appId: string): Promise<void> {
  await tx`
    /* exomem:remove-authenticator-app */
    UPDATE exomem_totp_authenticators SET removed_at = now() WHERE id = ${appId}::uuid
  `;
  await queueFactorNotice(tx, account, { change: "app_removed", factorName: APP_NAME, dedupeKey: `app_removed:${appId}` });
}
