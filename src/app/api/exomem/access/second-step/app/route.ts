import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { completeSecondStepWithApp } from "@/lib/exomem-hosted/second-step";
import { browserAdmission, secondStepCompleted } from "@/lib/exomem-hosted/second-step-routes";
import { signInDeviceCookieFromRequest } from "@/lib/exomem-hosted/sign-in-device";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { factorRoute, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/second-step/app: completes the second step with an authenticator-app
 * code. Body `{code}`. Answers as the passkey route does; a wrong code is 403 FACTOR_REFUSED and
 * draws the code-miss budgets. A waiting reset's cancel lives on the cancel page, which the step
 * links to — a locked app's code reaches it there without the account's budgets in the way.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "second_step.app", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const code = normalizeSignInCode(stringField(await readFactorBody(request, ["code"]), "code") ?? "");
    if (!code) throw exomemErrors.invalidRequest();
    const completed = await completeSecondStepWithApp(
      digest,
      { code, deviceCookie: signInDeviceCookieFromRequest(request), network: clientNetworkKey(clientAddressKey(request) ?? "unavailable") },
      totpSeedKeyRing(),
      browserAdmission(request)
    );
    return secondStepCompleted(request, requestId, completed);
  });
}
