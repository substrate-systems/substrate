import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { passkeyAuthenticationOptions } from "@/lib/exomem-hosted/passkeys";
import { clientAddressKey, EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "@/lib/exomem-hosted/rate-limit";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/passkey/options: options for "Sign in with a passkey" and email-field
 * autofill. Reads no account; one rate-limit write per network address. Answers
 * `{success, options, requestId}`; 404 while the switch is off or passkeys are unavailable here.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "passkey.options", { sameOrigin: true }, async (requestId) => {
    const settings = signInFactorSettings();
    if (!settings.passkeySignIn) throw exomemErrors.notFound();
    const network = clientNetworkKey(clientAddressKey(request) ?? "unavailable");
    if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.signInFactorOptionsNetwork, network))) throw exomemErrors.rateLimited();
    return json({ options: await passkeyAuthenticationOptions({ purpose: "sign_in" }, settings) }, requestId);
  });
}
