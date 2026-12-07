/**
 * The email check (decision 8, task 5.1): a six-digit code sent to the account address, bound to
 * the owner or recovery session that asked, living 15 minutes with five tries. A passed check is
 * one mailbox proof for one operation within 10 minutes. Only the check's random digest is stored;
 * the code is derived from it when the email is sent and when a code is compared.
 */

import { randomBytes } from "node:crypto";
import { SESSION_EMAIL_CHECK_MAX_TRIES, SESSION_EMAIL_CHECK_TTL_MS } from "@/lib/exomem/access-limits";
import { executeExomemSql, withExomemTransaction, type ExomemSql } from "./db";
import { dispatchQueuedEmailsSoon, enqueueExomemEmail } from "./email-outbox";
import { exomemErrors } from "./errors";
import { emitAccessEvent } from "./http";
import { EXOMEM_RATE_LIMITS, giveBackExomemRateLimit, takeExomemRateLimit } from "./rate-limit";
import { constantTimeSecretEqual, signInCodeForTokenDigest } from "./security";
import {
  giveBackSessionCheckUnit,
  lockFactorAccount,
  takePassedEmailCheck,
  takeSessionCheckUnit,
  type FactorActor,
} from "./sign-in-factor-state";

function sessionColumns(actor: FactorActor): { sessionId: string | null; recoverySessionId: string | null } {
  return actor.kind === "owner"
    ? { sessionId: actor.sessionId, recoverySessionId: null }
    : { sessionId: null, recoverySessionId: actor.recoverySessionId };
}

/** Sends a new check to the account address; a newer check replaces the session's open one. */
export async function sendEmailCheck(actor: FactorActor): Promise<{ expiresAt: string }> {
  if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.sessionEmailCheckSend, actor.tenantId))) {
    throw exomemErrors.rateLimited();
  }
  const { sessionId, recoverySessionId } = sessionColumns(actor);
  const expiresAt = new Date(Date.now() + SESSION_EMAIL_CHECK_TTL_MS);
  const queued = await withExomemTransaction(async (tx) => {
    const { account } = await lockFactorAccount(tx, actor);
    await tx`
      /* exomem:close-open-email-checks */
      UPDATE exomem_session_email_checks SET expires_at = LEAST(expires_at, now()), tries = ${SESSION_EMAIL_CHECK_MAX_TRIES}
      WHERE (session_id = ${sessionId}::uuid OR recovery_session_id = ${recoverySessionId}::uuid)
        AND passed_at IS NULL AND expires_at > now()
    `;
    const { rows } = await tx`
      /* exomem:insert-email-check */
      INSERT INTO exomem_session_email_checks (session_id, recovery_session_id, code_digest, expires_at)
      VALUES (${sessionId}::uuid, ${recoverySessionId}::uuid, ${randomBytes(32)}, ${expiresAt.toISOString()})
      RETURNING id
    `;
    const checkId = rows[0]!.id as string;
    return enqueueExomemEmail(tx, {
      kind: "session_email_check",
      dedupeKey: `session_email_check:${checkId}`,
      tenantId: account.tenantId,
      recipient: account.email,
      recipientTimeZone: account.timeZone,
      recipientEmailScheme: account.emailScheme,
      recipientThemeChoice: account.themeChoice,
      expiresAt,
      payload: { version: 1, checkId },
    });
  });
  if (queued) await dispatchQueuedEmailsSoon([queued]);
  return { expiresAt: expiresAt.toISOString() };
}

/**
 * Compares a code with the session's newest open check. The check's try and the session's
 * budget unit are taken in committed statements before the compare; a pass gives the unit back.
 */
export async function passEmailCheck(actor: FactorActor, code: string): Promise<void> {
  const { sessionId, recoverySessionId } = sessionColumns(actor);
  if (actor.kind === "owner") {
    await takeSessionCheckUnit(executeExomemSql, actor.sessionId);
  } else if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.recoverySessionCheckFailure, actor.recoverySessionId))) {
    throw exomemErrors.sessionChecksSpent();
  }
  const giveBack = async (execute: ExomemSql) => {
    if (actor.kind === "owner") await giveBackSessionCheckUnit(execute, actor.sessionId);
    else await giveBackExomemRateLimit(EXOMEM_RATE_LIMITS.recoverySessionCheckFailure, actor.recoverySessionId);
  };
  const counted = await executeExomemSql`
    /* exomem:count-email-check-try */
    UPDATE exomem_session_email_checks SET tries = tries + 1
    WHERE id = (
      SELECT id FROM exomem_session_email_checks
      WHERE (session_id = ${sessionId}::uuid OR recovery_session_id = ${recoverySessionId}::uuid)
        AND passed_at IS NULL AND expires_at > now() AND tries < ${SESSION_EMAIL_CHECK_MAX_TRIES}
      ORDER BY created_at DESC
      LIMIT 1
    ) AND tries < ${SESSION_EMAIL_CHECK_MAX_TRIES}
    RETURNING id, code_digest
  `;
  const check = counted.rows[0] as { id: string; code_digest: Buffer } | undefined;
  if (!check) {
    // Nothing was compared, so the try costs the session nothing.
    await giveBack(executeExomemSql);
    emitAccessEvent({ event: "access.email_check.refused", outcome: "denied", tenantId: actor.tenantId, stage: "no_check" });
    throw exomemErrors.ceremonyExpired();
  }
  if (!constantTimeSecretEqual(signInCodeForTokenDigest(check.code_digest, "email_check"), code)) {
    emitAccessEvent({ event: "access.email_check.refused", outcome: "denied", tenantId: actor.tenantId, stage: "mismatch" });
    throw exomemErrors.factorRefused();
  }
  await executeExomemSql`
    /* exomem:pass-email-check */
    UPDATE exomem_session_email_checks SET passed_at = now() WHERE id = ${check.id}::uuid AND passed_at IS NULL
  `;
  await giveBack(executeExomemSql);
  emitAccessEvent({ event: "access.email_check.passed", outcome: "succeeded", tenantId: actor.tenantId });
}

/**
 * The keys side's lock turn-on rule (decision 10): only a passed email check of this session
 * satisfies it, never the session's own sign-in. Uses the check.
 */
export async function takeFreshEmailCheck(tx: ExomemSql, actor: FactorActor): Promise<boolean> {
  return takePassedEmailCheck(tx, actor);
}
