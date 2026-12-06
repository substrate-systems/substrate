import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { recoverWithCode } from "@/lib/exomem-hosted/recovery";
import { recoveryOpened } from "@/lib/exomem-hosted/second-step-routes";
import { signInDeviceCookieFromRequest } from "@/lib/exomem-hosted/sign-in-device";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { codeKeySignaturesField, factorRoute, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/second-step/recovery: recovers the account with the typed code's
 * signature over the challenge, one per active code key. Body `{signatures: [{codeKeyId,
 * signature}]}`. Answers `{success, status: "recovery", destination: "/exomem/home", requestId}`
 * with the recovery cookies; a call where no signature verifies is 401 FACTOR_REFUSED and counts
 * as one try.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "second_step.recovery", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const body = await readFactorBody(request, ["signatures"]);
    const recovered = await recoverWithCode(digest, {
      signatures: codeKeySignaturesField(body),
      deviceCookie: signInDeviceCookieFromRequest(request),
      network: clientNetworkKey(clientAddressKey(request) ?? "unavailable"),
    });
    return recoveryOpened(request, requestId, recovered.tenantId, recovered.recovery);
  });
}
