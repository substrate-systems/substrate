import { NextResponse } from "next/server";
import { keysSideRecords } from "@/lib/exomem-hosted/ceremony-proof";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import {
  applyRecordedBrowserCookie,
  signingInBrowser,
} from "@/lib/exomem-hosted/recorded-browsers";
import { finishSignInReset } from "@/lib/exomem-hosted/sign-in-reset";
import { destinationFor } from "@/lib/exomem-hosted/second-step-routes";
import { applySessionCookies } from "@/lib/exomem-hosted/sessions";
import { applySignInDeviceCookie } from "@/lib/exomem-hosted/sign-in-device";
import {
  clearPendingCookie,
  pendingDigestFromRequest,
} from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, NO_STORE } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/finish: finishes the pending sign-in's due reset — every factor
 * and code removed, every session ended, every app disconnected — and signs this browser in on
 * the emailed code alone. Answers `{success, status: "accepted", destination, requestId}` with
 * the owner session's cookies; 409 before the due time or after the window, 423 under the lock.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.finish", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const finished = await finishSignInReset({
      pendingDigest: digest,
      browser: signingInBrowser(request),
      settings: signInFactorSettings(),
      records: keysSideRecords,
    });
    // Recovery never takes a download return: its plain answer is Home, spelled out here.
    const destination = (await destinationFor(request, finished.formNonce)) ?? "/exomem/home";
    const response = NextResponse.json(
      { success: true, status: "accepted", destination, requestId },
      { status: 200, headers: NO_STORE }
    );
    await applySessionCookies(response, finished, request);
    applyRecordedBrowserCookie(response, request);
    clearPendingCookie(response);
    applySignInDeviceCookie(response, finished.tenantId);
    return response;
  });
}
