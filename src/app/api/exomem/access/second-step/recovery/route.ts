import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { recoverWithCode } from "@/lib/exomem-hosted/recovery";
import { recoveryOpened } from "@/lib/exomem-hosted/second-step-routes";
import { signInDeviceCookieFromRequest } from "@/lib/exomem-hosted/sign-in-device";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, readFactorBody, stringField, uuidValue } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// An Ed25519 signature: 64 bytes as unpadded base64url.
const SIGNATURE_SHAPE = /^[A-Za-z0-9_-]{86}$/;

/**
 * POST /api/exomem/access/second-step/recovery: recovers the account with a code-key signature
 * over the challenge. Body `{codeKeyId, signature}`. Answers `{success, status: "recovery",
 * destination: "/exomem/home", requestId}` with the recovery cookies; a wrong signature is 403
 * FACTOR_REFUSED and draws the code-miss budgets.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "second_step.recovery", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const body = await readFactorBody(request, ["codeKeyId", "signature"]);
    const signature = stringField(body, "signature")!;
    if (!SIGNATURE_SHAPE.test(signature)) throw exomemErrors.invalidRequest();
    const recovered = await recoverWithCode(digest, {
      codeKeyId: uuidValue(body.codeKeyId),
      signature: Buffer.from(signature, "base64url"),
      deviceCookie: signInDeviceCookieFromRequest(request),
      network: clientNetworkKey(clientAddressKey(request) ?? "unavailable"),
    });
    return recoveryOpened(requestId, recovered.tenantId, recovered.recovery);
  });
}
