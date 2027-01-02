/**
 * The cookies of the second step and of a recovery session (decisions 2 and 7), and the actor a
 * factor route acts for. A recovery session has its own cookie pair, so the owner-session code,
 * which reads only the session cookie, never sees one.
 */

import type { NextResponse } from "next/server";
import { executeExomemSql } from "./db";
import { exomemErrors, ExomemHostedError } from "./errors";
import { signingInBrowser } from "./recorded-browsers";
import { constantTimeSecretEqual, digestSecret, tokenDigest } from "./security";
import {
  CSRF_HEADER,
  RECOVERY_CSRF_COOKIE,
  RECOVERY_SESSION_COOKIE,
  renamedValue,
  SESSION_COOKIE,
  SIGN_IN_PENDING_COOKIE,
} from "./renamed-cookies";
import { cookieValue, resolveExomemSession, validateMutationRequest, type SessionMaterial } from "./sessions";
import type { FactorActor } from "./sign-in-factor-state";

const PENDING_MAX_AGE_SECONDS = 10 * 60;

function common(maxAge: number) {
  return { secure: process.env.NODE_ENV === "production", sameSite: "strict" as const, path: "/", maxAge };
}

export function applyPendingCookie(response: NextResponse, secret: string): void {
  response.cookies.set(SIGN_IN_PENDING_COOKIE.name, secret, { ...common(PENDING_MAX_AGE_SECONDS), httpOnly: true });
}

export function clearPendingCookie(response: NextResponse): void {
  response.cookies.set(SIGN_IN_PENDING_COOKIE.name, "", { ...common(0), httpOnly: true });
}

/** The pending sign-in's digest from its cookie, or null. */
export function pendingDigestFromRequest(request: Request): Buffer | null {
  const secret = cookieValue(request, SIGN_IN_PENDING_COOKIE.name);
  return secret ? tokenDigest(secret) : null;
}

export function applyRecoveryCookies(
  response: NextResponse,
  material: Pick<SessionMaterial, "sessionToken" | "csrfToken" | "expiresAt">,
  now: Date = new Date()
): void {
  const maxAge = Math.max(0, Math.floor((material.expiresAt.getTime() - now.getTime()) / 1000));
  response.cookies.set(RECOVERY_SESSION_COOKIE.name, material.sessionToken, { ...common(maxAge), httpOnly: true });
  // Readable by Home's script, which echoes it in the CSRF header, as the owner session's is.
  response.cookies.set(RECOVERY_CSRF_COOKIE.name, material.csrfToken, { ...common(maxAge), httpOnly: false });
}

export function clearRecoveryCookies(response: NextResponse): void {
  response.cookies.set(RECOVERY_SESSION_COOKIE.name, "", { ...common(0), httpOnly: true });
  response.cookies.set(RECOVERY_CSRF_COOKIE.name, "", { ...common(0), httpOnly: false });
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
  const row = await findLiveRecoverySession(cookieValue(request, RECOVERY_SESSION_COOKIE.name));
  if (!row) throw exomemErrors.recoverySessionInvalid();
  if (options.mutation) {
    requireSameOrigin(request);
    const cookie = cookieValue(request, RECOVERY_CSRF_COOKIE.name);
    const header = renamedValue(CSRF_HEADER, (name) => request.headers.get(name));
    if (
      !cookie ||
      !header ||
      !constantTimeSecretEqual(cookie, header) ||
      !constantTimeSecretEqual(digestSecret(cookie).toString("base64url"), Buffer.from(row.csrf_digest).toString("base64url"))
    ) {
      throw exomemErrors.csrfRejected();
    }
  }
  return {
    kind: "recovery",
    recoverySessionId: row.id,
    tenantId: row.tenant_id,
    browser: signingInBrowser(request),
  };
}

/**
 * The actor of a factor route: the owner session when its cookie is present, otherwise the
 * recovery session. A route that serves only owners passes `ownerOnly`.
 */
export async function resolveFactorActor(
  request: Request,
  options: { mutation: boolean; ownerOnly?: boolean }
): Promise<FactorActor> {
  if (renamedValue(SESSION_COOKIE, (name) => cookieValue(request, name)) || options.ownerOnly) {
    try {
      const session = await resolveExomemSession(request);
      if (options.mutation) validateMutationRequest(request, session);
      return {
        kind: "owner",
        sessionId: session.id,
        tenantId: session.tenantId,
        userId: session.userId,
        reviewer: Boolean(session.reviewerCredentialId),
      };
    } catch (error) {
      // A dead owner cookie — a recovery revoked its session — must not hide a live recovery
      // session behind a 401. Only the session's own resolution falls back; a live session that
      // fails its CSRF proof still refuses, and owner-only routes never take the recovery path.
      if (
        options.ownerOnly ||
        !(error instanceof ExomemHostedError) ||
        error.code !== "EXOMEM_SESSION_INVALID"
      ) {
        throw error;
      }
    }
  }
  return resolveRecoveryActor(request, options);
}
