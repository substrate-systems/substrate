import { NextRequest, NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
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
import {
  oauthConsentPath,
  oauthContinuationToken,
  resolveOAuthContinuation,
  validateOAuthContinuationNonce,
} from "@/lib/exomem-hosted/oauth-continuity";
import {
  applySessionCookies,
  clearMagicLinkChallengeCookie,
  magicLinkChallengeFromRequest,
  validatePublicAccessRequest,
} from "@/lib/exomem-hosted/sessions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A six-digit code and, from an app's sign-in page, its form nonce.
const MAX_BODY_BYTES = 1024;
const BODY_KEYS = new Set(["code", "formNonce"]);
const NO_STORE = { "cache-control": "no-store" } as const;
// The consent page of no live request: it shows the expired request and asks the person to start again from their app.
const EXPIRED_REQUEST_PATH = "/exomem/authorize";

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

/**
 * Where the window that typed the code goes next. Mirrors `access/session/route.ts`: an app's
 * sign-in page names its own request with its form nonce, so a different tab's request cannot
 * redirect it. A request that is gone, replaced or expired sends the person to the expired-request page.
 */
async function destinationFor(
  request: NextRequest,
  formNonce: string | undefined
): Promise<string> {
  if (formNonce === undefined) return "/exomem/home";
  const transaction = oauthContinuationToken(request);
  const continuation = transaction ? await resolveOAuthContinuation(request) : null;
  return transaction &&
    continuation &&
    validateOAuthContinuationNonce({ continuation, transaction, formNonce })
    ? oauthConsentPath(transaction)
    : EXPIRED_REQUEST_PATH;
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
    const outcome = await redeemSignInCode({ code, browserChallenge });
    if (!outcome.ok) return refuse(outcome.stage);

    const response = NextResponse.json(
      {
        success: true,
        status: "accepted",
        destination: await destinationFor(request, body.formNonce as string | undefined),
        requestId,
      },
      { status: 200, headers: NO_STORE }
    );
    await applySessionCookies(response, outcome.session, request);
    // The challenge belongs to a link that is now used. A refusal keeps it, so the person can try again.
    clearMagicLinkChallengeCookie(response);
    emitAccessEvent({
      event: "access.sign_in_code.redeemed",
      outcome: "succeeded",
      requestId,
      tenantId: outcome.session.tenantId,
    });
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
