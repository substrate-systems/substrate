import { NextRequest, NextResponse } from "next/server";
import { exomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { exomemThemeChoice } from "@/lib/exomem/theme";
import {
  padStartResponse,
  redeemSignInCode,
  type SignInCodeRouteRefusalStage,
} from "@/lib/exomem-hosted/access";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import {
  accessErrorResponse,
  emitAccessEvent,
  newRequestId,
  readBoundedJsonRequest,
} from "@/lib/exomem-hosted/http";
import { admitInviteForBrowser, type AdmittedInvite } from "@/lib/exomem-hosted/invite-redemption";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import {
  clearOAuthContinuationCookie,
  liveOAuthContinuationForNonce,
} from "@/lib/exomem-hosted/oauth-continuity";
import {
  destinationFor,
  EXPIRED_REQUEST_PATH,
  openInvitationStep,
  recoveryOpened,
  secondStepOpened,
} from "@/lib/exomem-hosted/second-step-routes";
import { SecondStepRequired } from "@/lib/exomem-hosted/sign-in-factor-state";
import {
  applySessionCookies,
  clearMagicLinkChallengeCookie,
  magicLinkChallengeFromRequest,
  validatePublicAccessRequest,
} from "@/lib/exomem-hosted/sessions";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import {
  applyRecordedBrowserCookie,
  signingInBrowser,
} from "@/lib/exomem-hosted/recorded-browsers";
import { applySignInDeviceCookie } from "@/lib/exomem-hosted/sign-in-device";
import { pendingSignInReturn } from "@/lib/exomem-hosted/sign-in-return-cookie";
import { normalizeTimeZone } from "@/lib/exomem-hosted/time-zone";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A six-digit code, from an app's sign-in page its form nonce, and the window's time zone, email
// scheme and theme, which the link's redeem routes record too.
const MAX_BODY_BYTES = 1024;
const BODY_KEYS = new Set(["code", "formNonce", "timeZone", "emailScheme", "themeChoice"]);
const NO_STORE = { "cache-control": "no-store" } as const;

/** Every refusal, whatever stopped it, so the answer never tells a guesser which part was wrong. */
function refusal(): NextResponse {
  return NextResponse.json(
    {
      status: "code_refused",
      message: "That code did not work. Check the newest email, or request a new one.",
    },
    { status: 401, headers: NO_STORE }
  );
}

async function answer(request: NextRequest, requestId: string): Promise<NextResponse> {
  try {
    validatePublicAccessRequest(request);
    const input = await readBoundedJsonRequest(request, MAX_BODY_BYTES);
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some((key) => !BODY_KEYS.has(key))
    ) {
      throw exomemErrors.invalidRequest();
    }
    const body = input as Record<string, unknown>;
    if (body.formNonce !== undefined && typeof body.formNonce !== "string") {
      throw exomemErrors.invalidRequest();
    }
    const refuse = (stage: SignInCodeRouteRefusalStage): NextResponse => {
      emitAccessEvent({
        event: "access.sign_in_code.refused",
        outcome: "denied",
        requestId,
        stage,
      });
      return refusal();
    };
    const browserChallenge = magicLinkChallengeFromRequest(request);
    if (!browserChallenge) return refuse("no_challenge");
    const code = typeof body.code === "string" ? normalizeSignInCode(body.code) : null;
    if (!code) return refuse("bad_format");
    const timeZone = normalizeTimeZone(body.timeZone);
    const emailScheme = exomemEmailScheme(body.emailScheme);
    const themeChoice = exomemThemeChoice(body.themeChoice);
    const formNonce = body.formNonce as string | undefined;
    const address = clientAddressKey(request) ?? "unavailable";
    const outcome = await redeemSignInCode({
      code,
      browserChallenge,
      network: clientNetworkKey(address),
      browser: signingInBrowser(request),
      formNonce: formNonce ?? null,
      timeZone,
      emailScheme,
      themeChoice,
    });
    if (!outcome.ok) return refuse(outcome.stage);
    // An account with a factor goes on to its second step; one pending enrolment to Home's recovery view.
    if (outcome.kind === "second_step")
      return secondStepOpened(request, requestId, outcome.pendingSecret);
    if (outcome.kind === "recovery")
      return recoveryOpened(request, requestId, outcome.tenantId, outcome.recovery);

    let destination: string | null;
    let session: AdmittedInvite["session"];
    let tenantId: string;
    let connected = false;
    // The invitation's own event, counted as the invitation link's route counts it.
    let invitationRedeemed = false;
    if (outcome.kind === "sign_in") {
      destination = await destinationFor(request, formNonce);
      session = outcome.session;
      tenantId = outcome.session.tenantId;
    } else {
      // A new person's code admits the invitation as its link does, through the app's request
      // that this window names, when that request is still live. A window with no request, or
      // whose request is gone, is admitted without it and does not connect an app.
      const live =
        formNonce === undefined ? null : await liveOAuthContinuationForNonce(request, formNonce);
      let admitted: AdmittedInvite | null;
      try {
        admitted = await admitInviteForBrowser({
          inviteDigest: outcome.inviteDigest,
          oauth: live,
          // The code path has no switch for the monthly update email, so it starts off.
          options: {
            timeZone,
            emailScheme,
            themeChoice,
            monthlyUpdateEmail: false,
            browser: signingInBrowser(request),
          },
        });
      } catch (error) {
        // An existing owner with a factor: the invitation waits, unused, for the second step.
        if (!(error instanceof SecondStepRequired)) throw error;
        return openInvitationStep(request, requestId, {
          tenantId: error.tenantId,
          inviteDigest: outcome.inviteDigest,
          formNonce: formNonce ?? null,
        });
      }
      if (!admitted) return refuse("link_gone");
      destination = formNonce !== undefined && !live ? EXPIRED_REQUEST_PATH : admitted.destination;
      session = admitted.session;
      tenantId = admitted.tenantId;
      connected = admitted.connected;
      invitationRedeemed = !admitted.viaOAuth;
    }

    const signInReturn = pendingSignInReturn(request);
    destination = signInReturn.destination(destination);
    const response = NextResponse.json(
      { success: true, status: "accepted", destination, requestId },
      { status: 200, headers: NO_STORE }
    );
    signInReturn.clear(response);
    await applySessionCookies(response, session, request);
    applyRecordedBrowserCookie(response, request);
    // The challenge belongs to a link that is now used. A refusal keeps it, so the person can try again.
    clearMagicLinkChallengeCookie(response, request);
    // This browser is now known to the account: its later wrong codes spend only its own budget.
    applySignInDeviceCookie(response, tenantId);
    if (connected) clearOAuthContinuationCookie(response);
    emitAccessEvent({
      event: "access.sign_in_code.redeemed",
      outcome: "succeeded",
      requestId,
      tenantId,
    });
    if (invitationRedeemed) {
      emitAccessEvent({
        event: "access.invite.redeemed",
        outcome: "succeeded",
        requestId,
        tenantId,
      });
    }
    return response;
  } catch (error) {
    const response = accessErrorResponse({ error, event: "access.request.denied", requestId });
    response.headers.set("cache-control", "no-store");
    return response;
  }
}

/**
 * POST /api/exomem/access/magic-link/code: the six-digit code from the owner's sign-in email,
 * typed in the window that asked for the link. Body: `{code, formNonce?}`.
 *
 * Success signs this browser in and answers with where it goes next. Every refusal is the same
 * 401 and the same body, and every answer is padded to the start route's time floor, so neither
 * shape nor timing says which part failed.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const startedAtMs = performance.now();
  const response = await answer(request, newRequestId());
  await padStartResponse(startedAtMs);
  return response;
}
