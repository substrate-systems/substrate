import { exomemThemeChoice } from "@/lib/exomem/theme";
import { exomemEmailScheme } from "@/lib/email-templates/exomem-email";
import { normalizeTimeZone } from "@/lib/exomem-hosted/time-zone";
import { NextResponse } from "next/server";
import { admitFirstCloudOAuthInviteAtomic } from "@/lib/exomem-hosted/cloud-admission";
import { ExomemHostedError } from "@/lib/exomem-hosted/errors";
import { SecondStepRequired } from "@/lib/exomem-hosted/sign-in-factor-state";
import { newRequestId } from "@/lib/exomem-hosted/http";
import { readBoundedJsonRequest } from "@/lib/exomem-hosted/http";
import {
  authorizationRedirect,
  clearOAuthContinuationCookie,
  mintContinuationCode,
  oauthConsentPath,
  oauthContinuationDigest,
  oauthContinuationToken,
  resolveOAuthContinuation,
  validateOAuthContinuationNonce,
} from "@/lib/exomem-hosted/oauth-continuity";
import { oauthNoStoreHeaders } from "@/lib/exomem-hosted/oauth-http";
import { exomemPublicPageUrl } from "@/lib/exomem-hosted/public-origin";
import {
  clientAddressKey,
  EXOMEM_RATE_LIMITS,
  takeExomemRateLimit,
} from "@/lib/exomem-hosted/rate-limit";
import { applyRecordedBrowserCookie, signingInBrowser } from "@/lib/exomem-hosted/recorded-browsers";
import { tokenDigest } from "@/lib/exomem-hosted/security";
import {
  applySessionCookies,
  mintSessionMaterial,
  validatePublicAccessRequest,
} from "@/lib/exomem-hosted/sessions";
import { applySignInDeviceCookie } from "@/lib/exomem-hosted/sign-in-device";
import { openInvitationStep } from "@/lib/exomem-hosted/second-step-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function invalidRequest(): NextResponse {
  return NextResponse.json(
    { error: "invalid_request" },
    { status: 400, headers: oauthNoStoreHeaders() }
  );
}

function accessDenied(): NextResponse {
  return NextResponse.json(
    { error: "access_denied" },
    { status: 403, headers: oauthNoStoreHeaders() }
  );
}

function temporarilyUnavailable(requestId: string): NextResponse {
  return NextResponse.json(
    { error: "temporarily_unavailable", request_id: requestId },
    { status: 503, headers: { ...oauthNoStoreHeaders(), "retry-after": "1" } }
  );
}

export async function POST(request: Request): Promise<NextResponse> {
  const requestId = newRequestId();
  const continuation = await resolveOAuthContinuation(request);
  const transactionDigest = oauthContinuationDigest(request);
  const transaction = oauthContinuationToken(request);
  if (!continuation || !transactionDigest || !transaction) return invalidRequest();
  try {
    validatePublicAccessRequest(request);
    // Over the limit, the answer is the retryable one this route gives when Cloud has no room.
    if (
      !(await takeExomemRateLimit(
        EXOMEM_RATE_LIMITS.inviteRedeemIp,
        clientAddressKey(request) ?? "unknown"
      ))
    ) {
      return temporarilyUnavailable(requestId);
    }
    const body = await readBoundedJsonRequest(request, 4096);
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some(
        (key) => !["token", "nonce", "timeZone", "emailScheme", "themeChoice"].includes(key)
      ) ||
      typeof (body as { token?: unknown }).token !== "string" ||
      typeof (body as { nonce?: unknown }).nonce !== "string"
    ) {
      return invalidRequest();
    }
    if (
      !validateOAuthContinuationNonce({
        continuation,
        transaction,
        formNonce: (body as { nonce: string }).nonce,
      })
    ) {
      return invalidRequest();
    }
    const inviteDigest = tokenDigest((body as { token: string }).token);
    if (!inviteDigest) return accessDenied();
    const formNonce = (body as { nonce: string }).nonce;
    const session = mintSessionMaterial();
    const code = mintContinuationCode(continuation);
    let admitted: Awaited<ReturnType<typeof admitFirstCloudOAuthInviteAtomic>>;
    try {
      admitted = await admitFirstCloudOAuthInviteAtomic({
        inviteDigest,
        transactionDigest,
        sessionDigest: session.sessionDigest,
        csrfDigest: session.csrfDigest,
        sessionExpiresAt: session.expiresAt,
        codeDigest: code.codeDigest,
        codeExpiresAt: code.codeExpiresAt,
        timeZone: normalizeTimeZone((body as Record<string, unknown>).timeZone),
        emailScheme: exomemEmailScheme((body as Record<string, unknown>).emailScheme),
        themeChoice: exomemThemeChoice((body as Record<string, unknown>).themeChoice),
        browser: signingInBrowser(request),
      });
    } catch (caught) {
      // Reachable when the owner of a pre-payment account, which keeps its factors (a deleted one
      // loses them), redeems another invitation here. The invitation waits, unused, for the second
      // step, which completes through this window's app request (the form nonce), as on redeem.
      if (!(caught instanceof SecondStepRequired)) throw caught;
      return await openInvitationStep(request, requestId, { tenantId: caught.tenantId, inviteDigest, formNonce });
    }
    if (!admitted) return accessDenied();
    // A paid invite is admitted without a code; the consent page continues at checkout.
    const connected = admitted.grantId !== null;
    const response = NextResponse.redirect(
      connected
        ? authorizationRedirect(continuation, code.code)
        : exomemPublicPageUrl(oauthConsentPath(transaction)),
      303
    );
    for (const [name, value] of Object.entries(oauthNoStoreHeaders()))
      response.headers.set(name, value);
    await applySessionCookies(response, session, request);
    applyRecordedBrowserCookie(response, request);
    applySignInDeviceCookie(response, admitted.tenantId);
    if (connected) clearOAuthContinuationCookie(response);
    return response;
  } catch (error) {
    // HOSTED_ADMISSION_CLOSED is Cloud admission's "no room right now"
    // (cloud-admission.ts): retryable and never the invite's fault, so it gets
    // a 503 rather than an ordinary access denial.
    if (error instanceof ExomemHostedError && error.code === "HOSTED_ADMISSION_CLOSED") {
      return temporarilyUnavailable(requestId);
    }
    // An account that needs its factor, or is pending enrolment after a recovery: the page shows the
    // readable answer rather than a denial of the invitation.
    if (error instanceof ExomemHostedError && (error.code === "SIGN_IN_UNAVAILABLE" || error.code === "RECOVERY_UNFINISHED")) {
      return NextResponse.json(
        { error: error.code === "RECOVERY_UNFINISHED" ? "recovery_unfinished" : "sign_in_unavailable", error_description: error.message },
        { status: error.status, headers: oauthNoStoreHeaders() }
      );
    }
    return accessDenied();
  }
}
