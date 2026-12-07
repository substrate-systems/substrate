import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { ExomemHostedError, exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { completeSecondStepWithApp } from "@/lib/exomem-hosted/second-step";
import { browserAdmission, secondStepCompleted } from "@/lib/exomem-hosted/second-step-routes";
import { cancelResetOnStep, pendingForReset } from "@/lib/exomem-hosted/sign-in-reset";
import { signInDeviceCookieFromRequest } from "@/lib/exomem-hosted/sign-in-device";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/second-step/app: completes the second step with an authenticator-app
 * code. Body `{code}`. Answers as the passkey route does; a wrong code is 403 FACTOR_REFUSED and
 * draws the code-miss budgets. While a reset waits, a locked app's correct code cancels it and
 * answers `{success, reset: "cancelled", requestId}` with no session.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "second_step.app", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const code = normalizeSignInCode(stringField(await readFactorBody(request, ["code"]), "code") ?? "");
    if (!code) throw exomemErrors.invalidRequest();
    const network = clientNetworkKey(clientAddressKey(request) ?? "unavailable");
    const ring = totpSeedKeyRing();
    try {
      const completed = await completeSecondStepWithApp(
        digest,
        { code, deviceCookie: signInDeviceCookieFromRequest(request), network },
        ring,
        browserAdmission(request)
      );
      return secondStepCompleted(request, requestId, completed);
    } catch (error) {
      // A locked app refuses the step, but its correct code still cancels a waiting reset.
      if (!(error instanceof ExomemHostedError) || error.code !== "AUTHENTICATOR_LOCKED") throw error;
      const { tenantId } = await pendingForReset(digest);
      if (!(await cancelResetOnStep(tenantId, { code, network }, ring))) throw error;
      return json({ reset: "cancelled" }, requestId);
    }
  });
}
