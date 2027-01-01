import { exomemThemeChoice } from "@/lib/exomem/theme";
import { NextRequest, NextResponse } from "next/server";
import { exomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { accessErrorResponse, emitAccessEvent, newRequestId } from "@/lib/exomem-hosted/http";
import { admitInviteForBrowser } from "@/lib/exomem-hosted/invite-redemption";
import {
  clearOAuthContinuationCookie,
  oauthContinuationDigest,
  oauthContinuationToken,
  oauthFormNonceFromRequest,
  resolveOAuthContinuation,
  validateOAuthContinuationNonce,
} from "@/lib/exomem-hosted/oauth-continuity";
import {
  clientAddressKey,
  EXOMEM_RATE_LIMITS,
  takeExomemRateLimit,
} from "@/lib/exomem-hosted/rate-limit";
import { applyRecordedBrowserCookie, signingInBrowser } from "@/lib/exomem-hosted/recorded-browsers";
import { tokenDigest } from "@/lib/exomem-hosted/security";
import { applySessionCookies, validatePublicAccessRequest } from "@/lib/exomem-hosted/sessions";
import { applySignInDeviceCookie } from "@/lib/exomem-hosted/sign-in-device";
import { pendingSignInReturn } from "@/lib/exomem-hosted/sign-in-return-cookie";
import { openInvitationStep } from "@/lib/exomem-hosted/second-step-routes";
import { SecondStepRequired } from "@/lib/exomem-hosted/sign-in-factor-state";
import { normalizeTimeZone } from "@/lib/exomem-hosted/time-zone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const requestId = newRequestId();
  try {
    validatePublicAccessRequest(request);
    if (
      !(await takeExomemRateLimit(
        EXOMEM_RATE_LIMITS.inviteRedeemIp,
        clientAddressKey(request) ?? "unknown"
      ))
    ) {
      throw exomemErrors.rateLimited();
    }
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw exomemErrors.invalidRequest();
    }
    if (
      typeof body.token !== "string" ||
      body.token.length === 0 ||
      Object.keys(body).some(
        (key) =>
          key !== "token" &&
          key !== "timeZone" &&
          key !== "emailScheme" &&
          key !== "themeChoice" &&
          key !== "monthlyUpdateEmail"
      ) ||
      // The signup's choice on the monthly update email, when the client shows the switch.
      (body.monthlyUpdateEmail !== undefined && typeof body.monthlyUpdateEmail !== "boolean")
    ) {
      throw exomemErrors.invalidRequest();
    }
    // Only a client that showed the owner the switch may opt them in: a request that does not state the choice starts it off.
    const monthlyUpdateEmail = body.monthlyUpdateEmail === true;
    const timeZone = normalizeTimeZone(body.timeZone);
    const emailScheme = exomemEmailScheme(body.emailScheme);
    const themeChoice = exomemThemeChoice(body.themeChoice);
    const inviteDigest = tokenDigest(body.token);
    if (!inviteDigest) throw exomemErrors.accessTokenInvalid();
    const transaction = oauthContinuationToken(request);
    const formNonce = oauthFormNonceFromRequest(request);
    let oauth: Parameters<typeof admitInviteForBrowser>[0]["oauth"] = null;
    if (transaction || formNonce) {
      const transactionDigest = oauthContinuationDigest(request);
      if (!transaction || !transactionDigest || !formNonce) {
        throw exomemErrors.invalidRequest();
      }
      const continuation = await resolveOAuthContinuation(request);
      if (
        !continuation ||
        !validateOAuthContinuationNonce({ continuation, transaction, formNonce })
      ) {
        throw exomemErrors.invalidRequest();
      }
      oauth = { transaction, transactionDigest, continuation };
    }
    // A paid invite in an app's request is admitted without a code: the continuation stays open,
    // and the consent page continues at checkout with the new session.
    let admitted: Awaited<ReturnType<typeof admitInviteForBrowser>>;
    try {
      admitted = await admitInviteForBrowser({
        inviteDigest,
        oauth,
        options: {
          timeZone,
          emailScheme,
          themeChoice,
          monthlyUpdateEmail,
          browser: signingInBrowser(request),
        },
      });
    } catch (error) {
      // An existing owner with a factor: the invitation waits, unused, for the second step.
      if (!(error instanceof SecondStepRequired)) throw error;
      return await openInvitationStep(request, requestId, { tenantId: error.tenantId, inviteDigest, formNonce: formNonce ?? null });
    }
    if (!admitted) throw exomemErrors.accessTokenInvalid();
    const signInReturn = pendingSignInReturn(request);
    const response = NextResponse.json(
      {
        success: true,
        status: "accepted",
        destination: signInReturn.destination(admitted.destination),
        requestId,
      },
      // The answer sets the session: no cache keeps it, and no referrer keeps the app's request out of a link.
      { status: 200, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } }
    );
    signInReturn.clear(response);
    await applySessionCookies(response, admitted.session, request);
    applyRecordedBrowserCookie(response, request);
    applySignInDeviceCookie(response, admitted.tenantId);
    if (admitted.connected) clearOAuthContinuationCookie(response);
    if (!admitted.viaOAuth) {
      emitAccessEvent({
        event: "access.invite.redeemed",
        outcome: "succeeded",
        requestId,
        tenantId: admitted.tenantId,
      });
    }
    return response;
  } catch (error) {
    return accessErrorResponse({
      error,
      event: "access.request.denied",
      requestId,
    });
  }
}
