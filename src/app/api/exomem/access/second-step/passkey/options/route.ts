import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { passkeyAuthenticationOptions } from "@/lib/exomem-hosted/passkeys";
import { clientAddressKey, EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "@/lib/exomem-hosted/rate-limit";
import { findPendingSignIn } from "@/lib/exomem-hosted/second-step";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/second-step/passkey/options: options naming the account's passkeys,
 * bound to this pending sign-in. Answers `{success, options, requestId}`.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "second_step.passkey_options", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const network = clientNetworkKey(clientAddressKey(request) ?? "unavailable");
    if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.signInFactorOptionsNetwork, network))) throw exomemErrors.rateLimited();
    const pending = await findPendingSignIn(digest);
    const options = await passkeyAuthenticationOptions({ purpose: "second_step", ...pending }, signInFactorSettings());
    return json({ options }, requestId);
  });
}
