/**
 * The seven-day notified sign-in reset (change `add-sign-in-reset`, design decisions 1-6): a
 * person who lost every factor starts a reset after a correct emailed code; the account warns
 * for 168 hours, then the reset opens for another 168 and its finish removes every passkey, the
 * authenticator app and every code key. Anything the owner holds cancels it — mostly in the
 * database's own triggers (migration 0116); the routes here cover the cancels the triggers
 * cannot see: Home and the cancel page's proofs, which work with the emailed token or with the
 * account's typed email alone.
 */

import { createHmac, randomUUID } from "node:crypto";
import type { ExomemThemeChoice } from "@/lib/exomem/theme";
import type { ExomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { acceptConsecutiveAppCodes } from "./authenticator-app";
import { NO_KEYS_SIDE_RECORDS, type KeysSideRecords } from "./ceremony-proof";
import { CANCEL_CODE_KEY_VERSIONS, verifyCancelCodeSignatures, type CancelCodeKeySignature } from "./code-keys";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { enqueueExomemEmail } from "./email-outbox";
import { exomemErrors } from "./errors";
import { emitAccessEvent } from "./http";
import { EXOMEM_RATE_LIMITS, giveBackExomemRateLimit, takeExomemRateLimit } from "./rate-limit";
import { revokeEveryGrant } from "./grant-revocation";
import { mintSessionMaterial, type SessionMaterial } from "./sessions";
import { checkCeremonyChallenge, consumeChallengeDigest, mintCeremonyChallenge } from "./sign-in-challenge";
import { knownSignInDevice } from "./sign-in-device";
import { controlPlaneKeyFromEnv, resetCancelToken, tokenDigest } from "./security";
import type { FactorActor } from "./sign-in-factor-state";
import type { SignInFactorSettings, TotpSeedKeyRing } from "./sign-in-factor-settings";
import { consecutiveTotpCodeMatches, matchingTotpStep, mintTotpSecret } from "./totp";

const RESET_WAIT_MS = 168 * 60 * 60 * 1000;
const RESET_FINISH_WINDOW_MS = 168 * 60 * 60 * 1000;
/** The 30 days an owner-proved cancel sets before a new reset can start (decision 5). */
export const OWNER_PROVED_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
/** The start email's reminder goes a day before the reset is due (decision 2). */
const REMINDER_LEAD_MS = 24 * 60 * 60 * 1000;
const SWEEP_LIMIT = 100;
/** How long an ended row stays for the record once its notices went (decision 4). */
const ENDED_ROW_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** The `state` column's closed set, as `exomem_sign_in_resets_state_check` declares it. */
type SignInResetState = "waiting" | "cancelled" | "expired" | "finished";
/** The `cancel_reason` column's closed set, as `exomem_sign_in_resets_cancel_reason_check` declares it. */
type SignInResetCancelReason =
  | "factor_sign_in"
  | "factor_check"
  | "recovery"
  | "code_key"
  | "app_code"
  | "email_link"
  | "home"
  | "lock";

type ResetRow = {
  id: string;
  tenant_id: string;
  state: SignInResetState;
  requested_at: Date;
  due_at: Date;
  closes_at: Date;
  ended_at: Date | null;
  cancel_reason: SignInResetCancelReason | null;
  owner_proved: boolean;
};

/** The challenge a cancel-page proof carries: bound to the reset it cancels, nothing else. */
function resetCancelBinding(resetId: string): string {
  return `reset_cancel:${resetId}`;
}

/**
 * The pending sign-in a start or a finish rides on: the fresh emailed code's own row. The try
 * count does not filter it — a pending whose factor tries are spent is exactly who needs a
 * reset — so the row's own expiry bounds it.
 */
async function pendingForReset(
  digest: Buffer
): Promise<{ id: string; tenantId: string; formNonce: string | null }> {
  const { rows } = await executeExomemSql`
    /* exomem:sign-in-reset-pending */
    SELECT id, tenant_id, form_nonce FROM exomem_sign_in_pending
    WHERE secret_digest = ${digest} AND expires_at > now()
  `;
  const row = rows[0] as { id: string; tenant_id: string; form_nonce: string | null } | undefined;
  if (!row) throw exomemErrors.secondStepInvalid();
  return { id: row.id, tenantId: row.tenant_id, formNonce: row.form_nonce };
}

// --- The second step's reset state ---

/** What the second step may offer about a reset: a start, the waiting times, or a finish. */
export type StepResetView =
  /** The account could start one now: a factor held, no wait, no cool-down. */
  | { kind: "startable" }
  | { kind: "waiting"; requestedAt: string; dueAt: string }
  /** Due and inside the finish window: the step offers "Finish the reset". */
  | { kind: "due"; requestedAt: string; dueAt: string; closesAt: string }
  /** An owner-proved cancel inside 30 days refuses a new start; the step says until when. */
  | { kind: "cooldown"; until: string }
  /** Nothing to show: the setting is off, or the account holds no factor. */
  | { kind: "none" };

/**
 * The reset state a pending sign-in's step shows, read without a lock (the start rechecks under
 * the tenant row). The account's factor state decides whether a reset could ever be needed.
 */
export async function readStepReset(
  tx: ExomemSql,
  tenantId: string,
  resetOn: boolean
): Promise<StepResetView> {
  const { rows } = await tx`
    /* exomem:step-reset-view */
    SELECT
      (SELECT jsonb_build_object('requestedAt', reset.requested_at, 'dueAt', reset.due_at,
          'closesAt', reset.closes_at)
        FROM exomem_sign_in_resets AS reset
        WHERE reset.tenant_id = ${tenantId}::uuid AND reset.state = 'waiting') AS waiting,
      (SELECT max(reset.ended_at) + ${OWNER_PROVED_COOLDOWN_MS} * interval '1 millisecond'
        FROM exomem_sign_in_resets AS reset
        WHERE reset.tenant_id = ${tenantId}::uuid AND reset.owner_proved
          AND reset.state = 'cancelled'
          AND reset.ended_at > now() - ${OWNER_PROVED_COOLDOWN_MS} * interval '1 millisecond'
      ) AS cooldown_until,
      (EXISTS (SELECT 1 FROM exomem_passkeys AS passkey
          WHERE passkey.tenant_id = tenant.id AND passkey.revoked_at IS NULL)
        OR EXISTS (SELECT 1 FROM exomem_totp_authenticators AS app
          WHERE app.tenant_id = tenant.id AND app.removed_at IS NULL AND app.confirmed_at IS NOT NULL)
      ) AS resettable
    FROM exomem_tenants AS tenant WHERE tenant.id = ${tenantId}::uuid
  `;
  const row = rows[0] as
    | {
        waiting: { requestedAt: Date; dueAt: Date; closesAt: Date } | null;
        cooldown_until: Date | null;
        resettable: boolean;
      }
    | undefined;
  if (!row) throw exomemErrors.secondStepInvalid();
  const waiting = row.waiting;
  if (waiting) {
    if (waiting.dueAt.getTime() <= Date.now() && waiting.closesAt.getTime() > Date.now()) {
      return {
        kind: "due",
        requestedAt: waiting.requestedAt.toISOString(),
        dueAt: waiting.dueAt.toISOString(),
        closesAt: waiting.closesAt.toISOString(),
      };
    }
    if (waiting.dueAt.getTime() > Date.now()) {
      return { kind: "waiting", requestedAt: waiting.requestedAt.toISOString(), dueAt: waiting.dueAt.toISOString() };
    }
    // Past the window but still waiting: the sweep's expire lane has not reached it; the step
    // shows the waiting state and the sweep closes it.
    return { kind: "waiting", requestedAt: waiting.requestedAt.toISOString(), dueAt: waiting.dueAt.toISOString() };
  }
  if (!resetOn || row.resettable !== true) return { kind: "none" };
  if (row.cooldown_until) return { kind: "cooldown", until: row.cooldown_until.toISOString() };
  return { kind: "startable" };
}

// --- Start (decisions 1 and 2) ---

type ResetTenant = {
  id: string;
  owner_user_id: string;
  email: string;
  time_zone: string | null;
  email_scheme: ExomemEmailScheme | null;
  theme_choice: ExomemThemeChoice | null;
  resettable: boolean;
};

/** The tenant row `FOR UPDATE` first (the finish's lock order), with what the emails need. */
async function lockResetTenant(tx: ExomemSql, tenantId: string): Promise<ResetTenant> {
  const { rows } = await tx`
    /* exomem:sign-in-reset-lock-tenant */
    SELECT tenant.id, tenant.owner_user_id, owner.email::text AS email,
           tenant.time_zone, tenant.email_scheme, tenant.theme_choice,
           (EXISTS (SELECT 1 FROM exomem_passkeys AS passkey
               WHERE passkey.tenant_id = tenant.id AND passkey.revoked_at IS NULL)
             OR EXISTS (SELECT 1 FROM exomem_totp_authenticators AS app
               WHERE app.tenant_id = tenant.id AND app.removed_at IS NULL AND app.confirmed_at IS NOT NULL)
           ) AS resettable
    FROM exomem_tenants AS tenant
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
    WHERE tenant.id = ${tenantId}::uuid
      AND tenant.status IN ('provisioning', 'active', 'suspended') AND tenant.deleted_at IS NULL
    FOR UPDATE OF tenant
  `;
  const row = rows[0] as ResetTenant | undefined;
  if (!row) throw exomemErrors.secondStepInvalid();
  return row;
}

/**
 * Starts the waiting reset after the pending sign-in's emailed code. The start counts no try of
 * the step's five: it is not a factor compare. Refuses when the setting is off, the account has
 * nothing to reset, the keys side's records are unwired or its lock on, a reset already waits,
 * or an owner-proved cancel is inside 30 days. The start email, which carries the cancel link,
 * draws the account's email-send budget and goes out through the outbox with the reset.
 */
export async function startSignInReset(input: {
  pendingDigest: Buffer;
  deviceCookie: string | null;
  settings: SignInFactorSettings;
  records?: KeysSideRecords;
}): Promise<{ resetId: string; requestedAt: string; dueAt: string }> {
  const records = input.records ?? NO_KEYS_SIDE_RECORDS;
  if (!input.settings.resetOn) throw exomemErrors.notFound();
  const pending = await pendingForReset(input.pendingDigest);
  // The device that asked, for the runbook's "which browser started this"; a browser it does
  // not know contributes nothing.
  const requestDeviceId = knownSignInDevice(input.deviceCookie, pending.tenantId);
  if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.sessionEmailCheckSend, pending.tenantId))) {
    throw exomemErrors.rateLimited();
  }
  const resetId = randomUUID();
  const token = resetCancelToken(resetId);
  try {
    const started = await withExomemTransaction(async (tx) => {
      const tenant = await lockResetTenant(tx, pending.tenantId);
      if (!tenant.resettable) throw exomemErrors.signInResetRefused();
      // The lock's own recovery is the only way back while it is on; unwired records refuse the
      // same as an on lock, so a placeholder never lets a reset strand the owner.
      if (!records.wired || (await records.lockOn(tx, pending.tenantId))) {
        throw exomemErrors.signInResetLocked();
      }
      const inserted = await tx`
        /* exomem:sign-in-reset-start */
        INSERT INTO exomem_sign_in_resets (
          id, tenant_id, requested_at, due_at, closes_at, cancel_token_digest, request_device_id
        )
        SELECT ${resetId}::uuid, ${pending.tenantId}::uuid, now(), now() + ${RESET_WAIT_MS} * interval '1 millisecond',
               now() + ${RESET_WAIT_MS + RESET_FINISH_WINDOW_MS} * interval '1 millisecond',
               ${tokenDigest(token)}, ${requestDeviceId}
        WHERE NOT EXISTS (
          SELECT 1 FROM exomem_sign_in_resets AS waiting
          WHERE waiting.tenant_id = ${pending.tenantId}::uuid AND waiting.state = 'waiting'
        )
        AND NOT EXISTS (
          SELECT 1 FROM exomem_sign_in_resets AS cooled
          WHERE cooled.tenant_id = ${pending.tenantId}::uuid AND cooled.owner_proved
            AND cooled.state = 'cancelled'
            AND cooled.ended_at > now() - ${OWNER_PROVED_COOLDOWN_MS} * interval '1 millisecond'
        )
        RETURNING id, requested_at, due_at
      `;
      const reset = inserted.rows[0] as { id: string; requested_at: Date; due_at: Date } | undefined;
      if (!reset) {
        const waiting = await tx`
          /* exomem:sign-in-reset-start-waiting */
          SELECT id FROM exomem_sign_in_resets
          WHERE tenant_id = ${pending.tenantId}::uuid AND state = 'waiting'
        `;
        throw waiting.rows.length === 1
          ? exomemErrors.signInResetWaiting()
          : exomemErrors.signInResetCoolingDown();
      }
      await enqueueExomemEmail(tx, {
        kind: "sign_in_reset_started",
        dedupeKey: `sign_in_reset_started:${reset.id}`,
        tenantId: pending.tenantId,
        recipient: tenant.email,
        recipientTimeZone: tenant.time_zone,
        recipientEmailScheme: tenant.email_scheme,
        recipientThemeChoice: tenant.theme_choice,
        expiresAt: new Date(reset.due_at.getTime() + RESET_FINISH_WINDOW_MS),
        payload: {
          version: 1,
          tenantId: pending.tenantId,
          resetId: reset.id,
          requestedAt: reset.requested_at.toISOString(),
          dueAt: reset.due_at.toISOString(),
        },
      });
      return reset;
    });
    emitAccessEvent({ event: "access.sign_in_reset.started", outcome: "succeeded", tenantId: pending.tenantId });
    return {
      resetId: started.id,
      requestedAt: started.requested_at.toISOString(),
      dueAt: started.due_at.toISOString(),
    };
  } catch (error) {
    // A refused start sent no email: the drawn budget goes back.
    await giveBackExomemRateLimit(EXOMEM_RATE_LIMITS.sessionEmailCheckSend, pending.tenantId);
    throw error;
  }
}

// --- Cancels the triggers cannot see (decisions 3 and 4) ---

/**
 * Cancels the tenant's waiting reset in the caller's transaction and returns whether it did.
 * `owner_proved` is generated from the reason: the proof and Home reasons count, `email_link`
 * and `lock` do not.
 */
async function markResetCancelled(
  tx: ExomemSql,
  tenantId: string,
  reason: SignInResetCancelReason
): Promise<boolean> {
  const { rows } = await tx`
    /* exomem:sign-in-reset-cancel */
    UPDATE exomem_sign_in_resets
    SET state = 'cancelled', cancel_reason = ${reason}, ended_at = now()
    WHERE tenant_id = ${tenantId}::uuid AND state = 'waiting'
    RETURNING id
  `;
  return rows.length === 1;
}

/** "Cancel the reset" on Home (decision 3): an owner session's click, never a proof. */
export async function cancelResetFromHome(actor: FactorActor): Promise<void> {
  if (actor.kind !== "owner") throw exomemErrors.notFound();
  const cancelled = await withExomemTransaction(async (tx) => {
    await lockResetTenant(tx, actor.tenantId);
    return markResetCancelled(tx, actor.tenantId, "home");
  });
  if (!cancelled) throw exomemErrors.notFound();
}

// --- The cancel page (decision 4) ---

/** What the cancel page shows for its token: the times, and which proofs the account still holds. */
export type ResetCancelView = {
  state: SignInResetState;
  requestedAt: string;
  dueAt: string;
  closesAt: string;
  endedAt: string | null;
  proofs: { app: boolean; codeKeys: { id: string; version: number }[] };
};

async function resetByTokenDigest(execute: ExomemSql, digest: Buffer): Promise<ResetRow | null> {
  const { rows } = await execute`
    /* exomem:sign-in-reset-by-token */
    SELECT id, tenant_id, state, requested_at, due_at, closes_at, ended_at, cancel_reason, owner_proved
    FROM exomem_sign_in_resets WHERE cancel_token_digest = ${digest}
  `;
  return (rows[0] as ResetRow | undefined) ?? null;
}

function requireResetDigest(token: string | null | undefined): Buffer {
  const digest = token ? tokenDigest(token) : null;
  if (!digest) throw exomemErrors.accessTokenInvalid();
  return digest;
}

/** The cancel page's GET: reads the reset and the proofs it offers, and changes nothing. */
export async function readResetForCancelPage(token: string): Promise<ResetCancelView> {
  const reset = await resetByTokenDigest(executeExomemSql, requireResetDigest(token));
  if (!reset) throw exomemErrors.accessTokenInvalid();
  const { rows } = await executeExomemSql`
    /* exomem:sign-in-reset-cancel-proofs */
    SELECT
      EXISTS (SELECT 1 FROM exomem_totp_authenticators AS app
        WHERE app.tenant_id = ${reset.tenant_id}::uuid AND app.removed_at IS NULL
          AND app.confirmed_at IS NOT NULL) AS app,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', code_key.id, 'version', code_key.version)
          ORDER BY code_key.version)
        FROM exomem_code_keys AS code_key
        WHERE code_key.tenant_id = ${reset.tenant_id}::uuid AND code_key.revoked_at IS NULL), '[]'::jsonb) AS code_keys
  `;
  const proofs = rows[0] as { app: boolean; code_keys: { id: string; version: number }[] };
  return {
    state: reset.state,
    requestedAt: reset.requested_at.toISOString(),
    dueAt: reset.due_at.toISOString(),
    closesAt: reset.closes_at.toISOString(),
    endedAt: reset.ended_at?.toISOString() ?? null,
    proofs: { app: proofs!.app, codeKeys: proofs!.code_keys },
  };
}

/**
 * "Cancel the reset" without a proof (decision 4): the token proves only the mailbox, so the
 * cancel starts no cool-down. A second use finds no waiting reset and changes nothing.
 */
export async function cancelResetByToken(token: string): Promise<"cancelled" | "ended"> {
  const digest = requireResetDigest(token);
  const outcome = await withExomemTransaction(async (tx) => {
    const { rows } = await tx`
      /* exomem:sign-in-reset-cancel-by-token */
      UPDATE exomem_sign_in_resets
      SET state = 'cancelled', cancel_reason = 'email_link', ended_at = now()
      WHERE cancel_token_digest = ${digest} AND state = 'waiting'
      RETURNING tenant_id
    `;
    return rows[0] as { tenant_id: string } | undefined;
  });
  if (!outcome) return "ended";
  return "cancelled";
}

/**
 * Which waiting reset a cancel-only proof acts on: the emailed token's, or the account the
 * person typed the email of. With the token, a miss of the digest or an ended reset keeps the
 * old answers; with the email, everything but a right proof refuses the same way.
 */
type CancelProof = { token?: string | null; email?: string | null };
type CancelTarget = { tenantId: string; resetId: string };

/** The live account a typed email names, whether or not a reset waits: null for an unknown address. */
async function tenantIdByEmail(email: string): Promise<string | null> {
  const { rows } = await executeExomemSql`
    /* exomem:sign-in-reset-tenant-by-email */
    SELECT tenant.id
    FROM exomem_tenants AS tenant
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
    WHERE owner.email = ${email}::citext AND tenant.deleted_at IS NULL
      AND tenant.status IN ('provisioning', 'active', 'suspended')
  `;
  const row = rows[0] as { id: string } | undefined;
  return row ? row.id : null;
}

/**
 * The account a typed email names, with its waiting reset: null for an unknown address, an
 * account with no reset and an ended one alike.
 */
async function resetTargetByEmail(email: string): Promise<CancelTarget | null> {
  const { rows } = await executeExomemSql`
    /* exomem:sign-in-reset-by-email */
    SELECT reset.tenant_id, reset.id AS reset_id
    FROM exomem_sign_in_resets AS reset
    JOIN exomem_tenants AS tenant ON tenant.id = reset.tenant_id AND tenant.deleted_at IS NULL
      AND tenant.status IN ('provisioning', 'active', 'suspended')
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
    WHERE owner.email = ${email}::citext AND reset.state = 'waiting'
  `;
  const row = rows[0] as { tenant_id: string; reset_id: string } | undefined;
  return row ? { tenantId: row.tenant_id, resetId: row.reset_id } : null;
}

/**
 * A uuid that never exists, derived from the typed email under the control-plane key. An
 * unknown address answers every ask the same way: the same challenge shape, the same verify
 * work, the same refusal — only a right proof against a waiting reset ever cancels.
 */
function absentUuid(label: string, email: string): string {
  // Normalised as the citext lookup compares it, so `Foo@x.com` and `foo@x.com` name the same
  // absent stand-in and a tokenless answer never differs by how the address was typed.
  const bytes = createHmac("sha256", controlPlaneKeyFromEnv())
    .update(`exomem:sign-in-reset-absent\0${label}\0`, "utf8")
    .update(email.trim().toLowerCase(), "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The reset the proof may cancel, or the deterministic stand-in that never can. */
async function cancelTarget(proof: CancelProof): Promise<{ target: CancelTarget | null; ended: boolean }> {
  if (proof.token !== null && proof.token !== undefined) {
    const reset = await resetByTokenDigest(executeExomemSql, requireResetDigest(proof.token));
    if (!reset) throw exomemErrors.accessTokenInvalid();
    return {
      target: reset.state === "waiting" ? { tenantId: reset.tenant_id, resetId: reset.id } : null,
      ended: reset.state !== "waiting",
    };
  }
  if (proof.email !== null && proof.email !== undefined) {
    return { target: await resetTargetByEmail(proof.email.trim()), ended: false };
  }
  throw exomemErrors.invalidRequest();
}

/**
 * The code-key challenge of the cancel page: a ceremony challenge bound to the reset, signed by
 * any active code key like the recovery view's. With no waiting reset behind the token or the
 * email, the answer is a random challenge of the same shape bound to a reset that never was.
 */
export async function resetCancelCodeChallenge(proof: CancelProof): Promise<{
  challenge: string;
  codeKeys: { id: string; version: number }[];
  tenantId: string;
}> {
  const { target, ended } = await cancelTarget(proof);
  if (ended) throw exomemErrors.accessTokenInvalid();
  if (proof.token !== null && proof.token !== undefined && target) {
    // With the emailed token the mailbox already proved the account, so its real keys come back.
    const { rows } = await executeExomemSql`
      /* exomem:sign-in-reset-code-keys */
      SELECT code_key.id, code_key.version FROM exomem_code_keys AS code_key
      WHERE code_key.tenant_id = ${target.tenantId}::uuid AND code_key.revoked_at IS NULL
      ORDER BY code_key.version
    `;
    const minted = mintCeremonyChallenge("factor_check", resetCancelBinding(target.resetId));
    return {
      challenge: minted.challenge,
      codeKeys: rows.length > 0 ? (rows as { id: string; version: number }[]) : [{ id: absentUuid("key", target.resetId), version: 1 }],
      tenantId: target.tenantId,
    };
  }
  // Without the token every address gets the same answer: the challenge binds the reset if the
  // email names a waiting one, an absent one if not, and the key list is the fixed version set —
  // never the account's own. The tenant id stays because the typed code's key derives under it.
  // It is the account's id whether or not a reset waits, so asking again after a reset ends
  // returns the same uuid and the answer never shows the reset's state; an unknown address gets
  // a stable derived one.
  const ownerTenantId = await tenantIdByEmail(proof.email!.trim());
  const tenantId = ownerTenantId ?? absentUuid("tenant", proof.email!);
  const resetId = target?.resetId ?? absentUuid("reset", proof.email!);
  return {
    challenge: mintCeremonyChallenge("factor_check", resetCancelBinding(resetId)).challenge,
    codeKeys: CANCEL_CODE_KEY_VERSIONS.map((version) => ({
      id: `00000000-0000-4000-8000-${String(version).padStart(12, "0")}`,
      version,
    })),
    tenantId,
  };
}

/**
 * "I have my code" on the cancel page: a code-key signature over the reset's challenge, bounded
 * per network address only (decision 4) — never the account's code-miss budget, so a mailbox
 * holder cannot drain the owner's way back. Without the token, a wrong proof, an unknown
 * address and an account with no waiting reset all get the same refusal.
 */
export async function cancelResetByCodeKey(
  proof: CancelProof,
  input: { challenge: string; signatures: readonly CancelCodeKeySignature[]; network: string }
): Promise<"cancelled" | "ended"> {
  const { target, ended } = await cancelTarget(proof);
  if (ended) return "ended";
  const rule = EXOMEM_RATE_LIMITS.signInResetCodeNetwork;
  if (!(await takeExomemRateLimit(rule, input.network))) throw exomemErrors.rateLimited();
  const resetId = target?.resetId ?? absentUuid("reset", proof.email!);
  const checked = checkCeremonyChallenge(input.challenge, "factor_check", resetCancelBinding(resetId));
  const proved = await withExomemTransaction(async (tx) => {
    await consumeChallengeDigest(tx, checked.digest, checked.expiresAt);
    const key = await verifyCancelCodeSignatures(tx, {
      tenantId: target?.tenantId ?? absentUuid("tenant", proof.email!),
      // The key signs the challenge's digest, as the recovery-session proof does.
      challenge: checked.digest,
      signatures: input.signatures,
    });
    if (!key || !target) return false;
    return markResetCancelled(tx, target.tenantId, "code_key");
  });
  if (!proved) throw exomemErrors.factorRefused();
  await giveBackExomemRateLimit(rule, input.network);
  return "cancelled";
}

/**
 * "I have my app" on the cancel page: two consecutive codes of the account's app — locked or
 * not — cancel and grant nothing (decision 4). The pair's hit chance is the square of one
 * code's, so a guesser spread over many addresses gains nothing real for his tries. Bounded
 * per network address only: a miss draws neither the account's code-miss budget nor the app's
 * lock counter, so a mailbox holder cannot spend the owner's way back; a right pair uses up
 * both time steps under the app's replay rule. Without the token, a wrong pair, an unknown
 * address and an account with no waiting reset all get the same refusal.
 */
export async function cancelResetByAppCode(
  proof: CancelProof,
  input: { code: string; nextCode: string; network: string },
  ring: TotpSeedKeyRing
): Promise<"cancelled" | "ended"> {
  const { target, ended } = await cancelTarget(proof);
  if (ended) return "ended";
  const rule = EXOMEM_RATE_LIMITS.signInResetAppNetwork;
  if (!(await takeExomemRateLimit(rule, input.network))) throw exomemErrors.rateLimited();
  if (!target) {
    // The same work as a real compare — the row probe and the two TOTP checks that can only
    // miss — so the refusal of an unknown address costs and reads like a wrong code's.
    await executeExomemSql`
      /* exomem:sign-in-reset-app-absent-probe */
      SELECT id FROM exomem_totp_authenticators
      WHERE tenant_id = ${absentUuid("tenant", proof.email!)}::uuid AND removed_at IS NULL AND confirmed_at IS NOT NULL
    `;
    const secret = mintTotpSecret();
    const step = matchingTotpStep({ secret, code: input.code, afterStep: null });
    if (step !== null) consecutiveTotpCodeMatches(secret, input.nextCode, step + 1);
    throw exomemErrors.factorRefused();
  }
  const matched = await withExomemTransaction(async (tx) => {
    if (
      !(await acceptConsecutiveAppCodes(tx, {
        tenantId: target.tenantId,
        code: input.code,
        nextCode: input.nextCode,
        ring,
        whenLocked: true,
      }))
    ) {
      return false;
    }
    return markResetCancelled(tx, target.tenantId, "app_code");
  });
  if (!matched) throw exomemErrors.factorRefused();
  await giveBackExomemRateLimit(rule, input.network);
  return "cancelled";
}

// --- Finish (decision 6) ---

/**
 * Finishes a due reset after a fresh emailed code, in one transaction under the tenant row lock:
 * every passkey revoked with the cause `reset`, the app and every code key gone, every earlier
 * session and pending sign-in or email change ended, every assistant grant revoked, pending
 * enrolment cleared, the reset marked finished and this browser signed in on the emailed code.
 * Unwired records refuse the finish without touching the reset; a lock that came on during the
 * wait cancels it with `lock` — committed before the refusal answers.
 */
export async function finishSignInReset(input: {
  pendingDigest: Buffer;
  settings: SignInFactorSettings;
  records?: KeysSideRecords;
}): Promise<SessionMaterial & { sessionId: string; tenantId: string; formNonce: string | null }> {
  const records = input.records ?? NO_KEYS_SIDE_RECORDS;
  if (!input.settings.resetOn) throw exomemErrors.notFound();
  const pending = await pendingForReset(input.pendingDigest);
  const material = mintSessionMaterial();
  const outcome = await withExomemTransaction(async (tx) => {
    const tenant = await lockResetTenant(tx, pending.tenantId);
    // The records' placeholder cannot say whether the lock is on: fail closed — refuse the
    // finish and leave the reset waiting.
    if (!records.wired) throw exomemErrors.signInResetLocked();
    if (await records.lockOn(tx, pending.tenantId)) {
      // The lock's own recovery outranks the reset: the cancel commits with this transaction,
      // and the refusal answers below.
      await markResetCancelled(tx, pending.tenantId, "lock");
      return { locked: true } as const;
    }
    const { rows } = await tx`
      /* exomem:sign-in-reset-finish-read */
      SELECT id, due_at, closes_at FROM exomem_sign_in_resets
      WHERE tenant_id = ${pending.tenantId}::uuid AND state = 'waiting'
      FOR UPDATE
    `;
    const reset = rows[0] as { id: string; due_at: Date; closes_at: Date } | undefined;
    if (!reset || reset.due_at.getTime() > Date.now() || reset.closes_at.getTime() <= Date.now()) {
      throw exomemErrors.signInResetRefused();
    }
    // The emailed code is spent by the finish: the pending sign-in cannot sign in twice.
    const consumed = await tx`
      /* exomem:sign-in-reset-consume-pending */
      DELETE FROM exomem_sign_in_pending
      WHERE id = ${pending.id}::uuid AND tenant_id = ${pending.tenantId}::uuid AND expires_at > now()
      RETURNING id
    `;
    if (consumed.rows.length !== 1) throw exomemErrors.secondStepInvalid();
    await tx`
      /* exomem:sign-in-reset-revoke-passkeys */
      UPDATE exomem_passkeys SET revoked_at = now(), revoked_cause = 'reset'
      WHERE tenant_id = ${pending.tenantId}::uuid AND revoked_at IS NULL
    `;
    await tx`
      /* exomem:sign-in-reset-remove-app */
      UPDATE exomem_totp_authenticators SET removed_at = now()
      WHERE tenant_id = ${pending.tenantId}::uuid AND removed_at IS NULL
    `;
    await tx`
      /* exomem:sign-in-reset-revoke-code-keys */
      UPDATE exomem_code_keys SET revoked_at = now()
      WHERE tenant_id = ${pending.tenantId}::uuid AND revoked_at IS NULL
    `;
    await tx`
      /* exomem:sign-in-reset-revoke-sessions */
      UPDATE exomem_sessions SET revoked_at = now() WHERE tenant_id = ${pending.tenantId}::uuid AND revoked_at IS NULL
    `;
    await tx`
      /* exomem:sign-in-reset-revoke-recovery-sessions */
      UPDATE exomem_recovery_sessions SET revoked_at = now() WHERE tenant_id = ${pending.tenantId}::uuid AND revoked_at IS NULL
    `;
    await tx`/* exomem:sign-in-reset-drop-pending */ DELETE FROM exomem_sign_in_pending WHERE tenant_id = ${pending.tenantId}::uuid`;
    await tx`/* exomem:sign-in-reset-drop-email-change */ DELETE FROM exomem_email_changes WHERE tenant_id = ${pending.tenantId}::uuid`;
    await revokeEveryGrant(tx, pending.tenantId);
    // `recovered_at` marks the disconnect instant, as after a recovery: Home and the finish email
    // list the disconnected apps by it, and its acknowledgement clears the list.
    await tx`
      /* exomem:sign-in-reset-recovered-at */
      UPDATE exomem_tenants SET factors_pending_since = NULL, recovered_at = now(), recovery_acknowledged_at = NULL
      WHERE id = ${pending.tenantId}::uuid
    `;
    const finished = await tx`
      /* exomem:sign-in-reset-finish */
      UPDATE exomem_sign_in_resets SET state = 'finished', ended_at = now()
      WHERE id = ${reset.id}::uuid AND state = 'waiting'
      RETURNING id
    `;
    if (finished.rows.length !== 1) throw exomemErrors.signInResetRefused();
    const session = await tx`
      /* exomem:sign-in-reset-session */
      INSERT INTO exomem_sessions (
        user_id, tenant_id, session_digest, csrf_digest, expires_at, authenticated_at, auth_methods
      ) VALUES (
        ${tenant.owner_user_id}::uuid, ${pending.tenantId}::uuid, ${material.sessionDigest}, ${material.csrfDigest},
        ${material.expiresAt.toISOString()}, now(), ARRAY['email_code']::text[]
      )
      RETURNING id
    `;
    return { sessionId: session.rows[0]!.id as string };
  });
  if ("locked" in outcome) throw exomemErrors.signInResetLocked();
  return { ...material, sessionId: outcome.sessionId, tenantId: pending.tenantId, formNonce: pending.formNonce };
}

// --- The lifecycle sweep (decisions 2 and 3): reminders, expiry and the end notices ---

export type SignInResetSweepResult = {
  reminded: number;
  dueNotified: number;
  expired: number;
  endedNotified: number;
  /** Ended rows deleted past their retention (any end state, notices sent). */
  pruned: number;
};

type SweepOwnerRow = {
  id: string;
  tenant_id: string;
  state: SignInResetState;
  cancel_reason: SignInResetCancelReason | null;
  owner_proved: boolean;
  requested_at: Date;
  due_at: Date;
  closes_at: Date;
  ended_at: Date | null;
  email: string;
  time_zone: string | null;
  email_scheme: ExomemEmailScheme | null;
  theme_choice: ExomemThemeChoice | null;
};

function addresseeOf(row: SweepOwnerRow) {
  return {
    recipient: row.email,
    recipientTimeZone: row.time_zone,
    recipientEmailScheme: row.email_scheme,
    recipientThemeChoice: row.theme_choice,
  };
}

/** The owner rows of a marked set of resets, for the emails the sweep enqueues. */
async function sweepRows(ids: readonly string[]): Promise<SweepOwnerRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await executeExomemSql`
    /* exomem:sign-in-reset-sweep-rows */
    SELECT reset.id, reset.tenant_id, reset.state, reset.cancel_reason, reset.owner_proved,
           reset.requested_at, reset.due_at, reset.closes_at, reset.ended_at,
           owner.email::text AS email, tenant.time_zone, tenant.email_scheme, tenant.theme_choice
    FROM exomem_sign_in_resets AS reset
    JOIN exomem_tenants AS tenant ON tenant.id = reset.tenant_id
    JOIN exomem_users AS owner ON owner.id = tenant.owner_user_id AND owner.deleted_at IS NULL
    WHERE reset.id = ANY(${ids}::uuid[])
  `;
  return rows as SweepOwnerRow[];
}

/**
 * The minute sweep's reset lane (decisions 2 and 3), in bounded statements with unique dedupe
 * keys: the 24-hour reminder and the due notice of a still-waiting reset, the expiry of one whose
 * window closed, and the email and content-free event of every ended reset still unnotified. An
 * owner whose account is gone or whose reset row vanished leaves nothing to send.
 */
export async function sweepSignInResets(limit = SWEEP_LIMIT, resetOn = true): Promise<SignInResetSweepResult> {
  const bounded = Math.max(1, Math.min(Math.floor(limit), 1_000));

  // Expiry first: a window that closed turns the wait into an ended reset, which the notice lane
  // below then announces.
  const expired = await executeExomemSql`
    /* exomem:sign-in-reset-sweep-expire */
    UPDATE exomem_sign_in_resets SET state = 'expired', ended_at = now()
    WHERE id IN (
      SELECT id FROM exomem_sign_in_resets
      WHERE state = 'waiting' AND closes_at <= now() ORDER BY closes_at LIMIT ${bounded}
    )
    RETURNING id
  `;

  // Each mark commits with its email in one transaction, so a failed enqueue never leaves a
  // flag set over an unsent notice; two sweeps racing a row collide on the dedupe key. While
  // the setting is off, the reminder and due emails wait too — they are the "your reset is
  // coming due" lane of a feature that is off — and go out when it is on again if the reset
  // still waits.
  const remindable = resetOn
    ? await executeExomemSql`
        /* exomem:sign-in-reset-sweep-remind-candidates */
        SELECT id FROM exomem_sign_in_resets
        WHERE state = 'waiting' AND reminded_at IS NULL
          AND due_at <= now() + ${REMINDER_LEAD_MS} * interval '1 millisecond'
          AND due_at > now()
        ORDER BY due_at LIMIT ${bounded}
      `
    : { rows: [] };
  const remindableRows = await sweepRows(remindable.rows.map((row) => String(row.id)));
  for (const row of remindableRows) {
    await withExomemTransaction(async (tx) => {
      await enqueueExomemEmail(tx, {
        kind: "sign_in_reset_reminder",
        dedupeKey: `sign_in_reset_reminder:${row.id}`,
        tenantId: row.tenant_id,
        ...addresseeOf(row),
        expiresAt: row.closes_at,
        payload: { version: 1, tenantId: row.tenant_id, resetId: row.id },
      });
      await tx`
        /* exomem:sign-in-reset-sweep-remind */
        UPDATE exomem_sign_in_resets SET reminded_at = now()
        WHERE id = ${row.id}::uuid AND reminded_at IS NULL
      `;
    });
  }

  const dueMark = resetOn
    ? await executeExomemSql`
        /* exomem:sign-in-reset-sweep-due-candidates */
        SELECT id FROM exomem_sign_in_resets
        WHERE state = 'waiting' AND due_notified_at IS NULL AND due_at <= now() AND closes_at > now()
        ORDER BY due_at LIMIT ${bounded}
      `
    : { rows: [] };
  const dueRows = await sweepRows(dueMark.rows.map((row) => String(row.id)));
  for (const row of dueRows) {
    await withExomemTransaction(async (tx) => {
      await enqueueExomemEmail(tx, {
        kind: "sign_in_reset_due",
        dedupeKey: `sign_in_reset_due:${row.id}`,
        tenantId: row.tenant_id,
        ...addresseeOf(row),
        expiresAt: row.closes_at,
        payload: { version: 1, tenantId: row.tenant_id, resetId: row.id },
      });
      await tx`
        /* exomem:sign-in-reset-sweep-due */
        UPDATE exomem_sign_in_resets SET due_notified_at = now()
        WHERE id = ${row.id}::uuid AND due_notified_at IS NULL
      `;
    });
  }

  // Every ended reset whose owner was not told yet: the trigger-driven cancels land here, and
  // the route-driven ones take the same path.
  const unnotified = await executeExomemSql`
    /* exomem:sign-in-reset-sweep-ended */
    SELECT reset.id FROM exomem_sign_in_resets AS reset
    WHERE reset.state <> 'waiting' AND reset.notified_at IS NULL
    ORDER BY reset.ended_at LIMIT ${bounded}
  `;
  const endedRows = await sweepRows(unnotified.rows.map((row) => String(row.id)));
  let endedNotified = 0;
  for (const row of endedRows) {
    const kind =
      row.state === "cancelled"
        ? ("sign_in_reset_cancelled" as const)
        : row.state === "expired"
          ? ("sign_in_reset_expired" as const)
          : ("sign_in_reset_finished" as const);
    await withExomemTransaction(async (tx) => {
      await enqueueExomemEmail(tx, {
        kind,
        dedupeKey: `${kind}:${row.id}`,
        tenantId: row.tenant_id,
        ...addresseeOf(row),
        payload: { version: 1, tenantId: row.tenant_id, resetId: row.id },
      });
      const marked = await tx`
        /* exomem:sign-in-reset-sweep-notified */
        UPDATE exomem_sign_in_resets SET notified_at = now()
        WHERE id = ${row.id}::uuid AND notified_at IS NULL
        RETURNING id
      `;
      if (marked.rows.length === 1) {
        emitAccessEvent({
          event: `access.sign_in_reset.${row.state}`,
          outcome: "succeeded",
          tenantId: row.tenant_id,
          reason: row.cancel_reason ?? undefined,
        });
      }
    });
    endedNotified += 1;
  }

  // The prune (decision 4): `cancelled` and `expired` rows keep their record only while it may
  // still matter — the notice sent and `ended_at` older than thirty days — then go in one
  // bounded delete. `finished` rows stay: rare, and they are the record of a takeover.
  const pruned = await executeExomemSql`
    /* exomem:sign-in-reset-sweep-prune */
    DELETE FROM exomem_sign_in_resets WHERE id IN (
      SELECT id FROM exomem_sign_in_resets
      WHERE state IN ('cancelled', 'expired') AND notified_at IS NOT NULL
        AND ended_at < now() - ${ENDED_ROW_RETENTION_MS} * interval '1 millisecond'
      ORDER BY ended_at LIMIT ${bounded}
    )
    RETURNING id
  `;
  return {
    reminded: remindableRows.length,
    dueNotified: dueRows.length,
    expired: expired.rows.length,
    endedNotified,
    pruned: pruned.rows.length,
  };
}
