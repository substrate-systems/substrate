/**
 * The cookies of the second step and of a recovery session (decisions 2 and 7), and the actor a
 * factor route acts for. A recovery session has its own cookie pair, so the owner-session code,
 * which reads only `exomem_session`, never sees one.
 */

import type { NextResponse } from "next/server";
import { executeExomemSql } from "./db";
import { exomemErrors } from "./errors";
import { constantTimeSecretEqual, digestSecret, tokenDigest } from "./security";
import {
  cookieValue,
  EXOMEM_CSRF_HEADER,
  EXOMEM_SESSION_COOKIE,
  resolveExomemSession,
  validateMutationRequest,
  type SessionMaterial,
} from "./sessions";
import type { FactorActor } from "./sign-in-factor-state";

const EXOMEM_SIGN_IN_PENDING_COOKIE = "exomem_sign_in_pending";
const EXOMEM_RECOVERY_SESSION_COOKIE = "exomem_recovery_session";
const EXOMEM_RECOVERY_CSRF_COOKIE = "exomem_recovery_csrf";

const PENDING_MAX_AGE_SECONDS = 10 * 60;

function common(maxAge: number) {
  return { secure: process.env.NODE_ENV === "production", sameSite: "strict" as const, path: "/", maxAge };
}

export function applyPendingCookie(response: NextResponse, secret: string): void {
  response.cookies.set(EXOMEM_SIGN_IN_PENDING_COOKIE, secret, { ...common(PENDING_MAX_AGE_SECONDS), httpOnly: true });
}

export function clearPendingCookie(response: NextResponse): void {
  response.cookies.set(EXOMEM_SIGN_IN_PENDING_COOKIE, "", { ...common(0), httpOnly: true });
}

/** The pending sign-in's digest from its cookie, or null. */
export function pendingDigestFromRequest(request: Request): Buffer | null {
  const secret = cookieValue(request, EXOMEM_SIGN_IN_PENDING_COOKIE);
  return secret ? tokenDigest(secret) : null;
}

export function applyRecoveryCookies(
  response: NextResponse,
  material: Pick<SessionMaterial, "sessionToken" | "csrfToken" | "expiresAt">,
  now: Date = new Date()
): void {
  const maxAge = Math.max(0, Math.floor((material.expiresAt.getTime() - now.getTime()) / 1000));
  response.cookies.set(EXOMEM_RECOVERY_SESSION_COOKIE, material.sessionToken, { ...common(maxAge), httpOnly: true });
  // Readable by Home's script, which echoes it in the CSRF header, as the owner session's is.
  response.cookies.set(EXOMEM_RECOVERY_CSRF_COOKIE, material.csrfToken, { ...common(maxAge), httpOnly: false });
}

export function clearRecoveryCookies(response: NextResponse): void {
  response.cookies.set(EXOMEM_RECOVERY_SESSION_COOKIE, "", { ...common(0), httpOnly: true });
  response.cookies.set(EXOMEM_RECOVERY_CSRF_COOKIE, "", { ...common(0), httpOnly: false });
}

function requireSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (!origin || !host) throw exomemErrors.csrfRejected();
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw exomemErrors.csrfRejected();
  }
  if (!["http:", "https:"].includes(url.protocol) || url.host.toLowerCase() !== host.toLowerCase()) {
    throw exomemErrors.csrfRejected();
  }
}

/** The live recovery session of a cookie value, on an account still pending enrolment, or null. */
export async function findLiveRecoverySession(
  token: string | null | undefined
): Promise<{ id: string; tenant_id: string; csrf_digest: Buffer } | null> {
  const digest = token ? tokenDigest(token) : null;
  if (!digest) return null;
  const { rows } = await executeExomemSql`
    /* exomem:find-recovery-session */
    SELECT recovery.id, recovery.tenant_id, recovery.csrf_digest
    FROM exomem_recovery_sessions AS recovery
    JOIN exomem_tenants AS tenant ON tenant.id = recovery.tenant_id AND tenant.factors_pending_since IS NOT NULL
    WHERE recovery.session_digest = ${digest} AND recovery.revoked_at IS NULL AND recovery.expires_at > now()
  `;
  return (rows[0] as { id: string; tenant_id: string; csrf_digest: Buffer } | undefined) ?? null;
}

/** The live recovery session of the request's cookie, with its CSRF check on a mutation. */
export async function resolveRecoveryActor(
  request: Request,
  options: { mutation: boolean }
): Promise<Extract<FactorActor, { kind: "recovery" }>> {
  const row = await findLiveRecoverySession(cookieValue(request, EXOMEM_RECOVERY_SESSION_COOKIE));
  if (!row) throw exomemErrors.recoverySessionInvalid();
  if (options.mutation) {
    requireSameOrigin(request);
    const cookie = cookieValue(request, EXOMEM_RECOVERY_CSRF_COOKIE);
    const header = request.headers.get(EXOMEM_CSRF_HEADER);
    if (
      !cookie ||
      !header ||
      !constantTimeSecretEqual(cookie, header) ||
      !constantTimeSecretEqual(digestSecret(cookie).toString("base64url"), Buffer.from(row.csrf_digest).toString("base64url"))
    ) {
      throw exomemErrors.csrfRejected();
    }
  }
  return { kind: "recovery", recoverySessionId: row.id, tenantId: row.tenant_id };
}

/**
 * The actor of a factor route: the owner session when its cookie is present, otherwise the
 * recovery session. A route that serves only owners passes `ownerOnly`.
 */
export async function resolveFactorActor(
  request: Request,
  options: { mutation: boolean; ownerOnly?: boolean }
): Promise<FactorActor> {
  if (cookieValue(request, EXOMEM_SESSION_COOKIE) || options.ownerOnly) {
    const session = await resolveExomemSession(request);
    if (options.mutation) validateMutationRequest(request, session);
    return {
      kind: "owner",
      sessionId: session.id,
      tenantId: session.tenantId,
      userId: session.userId,
      reviewer: Boolean(session.reviewerCredentialId),
    };
  }
  return resolveRecoveryActor(request, options);
}
