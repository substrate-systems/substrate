/**
 * The HTTP side of the second step and of recovery (decisions 2, 7 and 11): opening the step from
 * the code and invitation routes, finishing it with the session cookies, the device cookie and the
 * OAuth continuation, and the recovery session's cookies.
 */

import { NextResponse } from "next/server";
import { emitAccessEvent } from "./http";
import { admitInviteForBrowser, type AdmittedInvite } from "./invite-redemption";
import {
  clearOAuthContinuationCookie,
  liveOAuthContinuationForNonce,
  oauthConsentPathForNonce,
} from "./oauth-continuity";
import { applyRecordedBrowserCookie, signingInBrowser } from "./recorded-browsers";
import type { SecondStepCompleted, AdmitWithFactorCheck } from "./second-step";
import { openInvitationSecondStep } from "./second-step";
import { generateExternalToken, tokenDigest } from "./security";
import {
  applySessionCookies,
  clearMagicLinkChallengeCookie,
  clearSessionCookies,
  type SessionMaterial,
} from "./sessions";
import { applySignInDeviceCookie } from "./sign-in-device";
import {
  applyPendingCookie,
  applyRecoveryCookies,
  clearPendingCookie,
  clearRecoveryCookies,
} from "./sign-in-factor-cookies";
import { NO_STORE } from "./sign-in-factor-routes";
import { pendingSignInReturn } from "./sign-in-return-cookie";

// The consent page of no live request: it shows the expired request and asks the person to start again from their app.
export const EXPIRED_REQUEST_PATH = "/exomem/authorize";
const RECOVERY_VIEW_PATH = "/exomem/home";

/**
 * Where a window goes after signing in. An app's sign-in page names its own request with its form
 * nonce; a request that is gone, replaced or expired sends the person to the expired-request page.
 */
export async function destinationFor(
  request: Request,
  formNonce: string | null | undefined
): Promise<string | null> {
  // A missing or empty nonce is no flow of its own: null, for the caller to decide over.
  if (!formNonce) return null;
  return (await oauthConsentPathForNonce(request, formNonce)) ?? EXPIRED_REQUEST_PATH;
}

/** The answer that opens the second step: the page shows it; the cookie holds the step's secret. */
export function secondStepOpened(
  request: Request,
  requestId: string,
  pendingSecret: string
): NextResponse {
  const response = NextResponse.json(
    { success: true, status: "second_step", requestId },
    { status: 200, headers: NO_STORE }
  );
  applyPendingCookie(response, pendingSecret);
  clearMagicLinkChallengeCookie(response, request);
  return response;
}

/** Opens the second step for an invitation that an owner with a factor redeems; the invitation stays unused. */
export async function openInvitationStep(
  request: Request,
  requestId: string,
  input: { tenantId: string; inviteDigest: Buffer; formNonce: string | null }
): Promise<NextResponse> {
  const pendingSecret = generateExternalToken();
  await openInvitationSecondStep({ ...input, pendingDigest: tokenDigest(pendingSecret)! });
  return secondStepOpened(request, requestId, pendingSecret);
}

/** The answer that starts a recovery session: Home's recovery view, its own cookies, this browser known. */
export function recoveryOpened(
  request: Request,
  requestId: string,
  tenantId: string,
  material: Pick<SessionMaterial, "sessionToken" | "csrfToken" | "expiresAt">
): NextResponse {
  const response = NextResponse.json(
    { success: true, status: "recovery", destination: RECOVERY_VIEW_PATH, requestId },
    { status: 200, headers: NO_STORE }
  );
  applyRecoveryCookies(response, material);
  // The recovery revoked every owner session, so a stale owner cookie that still sits in the
  // browser goes with it: left in place it would shadow this recovery session for its seven days.
  clearSessionCookies(response, request);
  clearPendingCookie(response);
  clearMagicLinkChallengeCookie(response, request);
  applySignInDeviceCookie(response, tenantId);
  return response;
}

/** The invitation admission a second step completes, through the window's live app request. */
export function browserAdmission(
  request: Request
): AdmitWithFactorCheck<AdmittedInvite & { expired: boolean }> {
  return async ({ inviteDigest, formNonce, ownerFactorCheck }) => {
    const live =
      formNonce === null ? null : await liveOAuthContinuationForNonce(request, formNonce);
    const admitted = await admitInviteForBrowser({
      inviteDigest,
      oauth: live,
      // The second step records no window preferences: the account already has them.
      options: { monthlyUpdateEmail: false, ownerFactorCheck, browser: signingInBrowser(request) },
    });
    return admitted ? { ...admitted, expired: formNonce !== null && !live } : null;
  };
}

/** The answer of a completed second step: the owner session, this browser known, the app request resumed. */
export async function secondStepCompleted(
  request: Request,
  requestId: string,
  completed: SecondStepCompleted<AdmittedInvite & { expired: boolean }>
): Promise<NextResponse> {
  const invitation = completed.kind === "invitation" ? completed.admitted : null;
  const signInReturn = pendingSignInReturn(request);
  // An invitation's destination is its flow's own, even when the flow answers Home;
  // a plain second step carries no flow, so a pending return may apply.
  const destination = signInReturn.destination(
    invitation
      ? invitation.expired
        ? EXPIRED_REQUEST_PATH
        : invitation.destination
      : await destinationFor(request, completed.formNonce)
  );
  const response = NextResponse.json(
    { success: true, status: "accepted", destination, requestId },
    { status: 200, headers: NO_STORE }
  );
  signInReturn.clear(response);
  await applySessionCookies(
    response,
    invitation
      ? invitation.session
      : (completed as Extract<typeof completed, { kind: "session" }>).session,
    request
  );
  applyRecordedBrowserCookie(response, request);
  clearPendingCookie(response);
  clearRecoveryCookies(response);
  applySignInDeviceCookie(response, completed.tenantId);
  if (invitation?.connected) clearOAuthContinuationCookie(response);
  if (invitation && !invitation.viaOAuth) {
    emitAccessEvent({
      event: "access.invite.redeemed",
      outcome: "succeeded",
      requestId,
      tenantId: completed.tenantId,
    });
  }
  return response;
}

/** After a recovery session's first factor: the new owner session replaces the recovery cookies. */
export async function recoveryFinished(
  request: Request,
  requestId: string,
  body: Record<string, unknown>,
  ownerSession: Pick<SessionMaterial, "sessionToken" | "csrfToken" | "expiresAt">
): Promise<NextResponse> {
  const response = NextResponse.json(
    { success: true, ...body, status: "recovered", destination: "/exomem/home", requestId },
    { status: 200, headers: NO_STORE }
  );
  await applySessionCookies(response, ownerSession, request);
  applyRecordedBrowserCookie(response, request);
  clearRecoveryCookies(response);
  return response;
}
