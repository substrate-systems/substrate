import { NextResponse } from "next/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { signingInBrowser } from "@/lib/exomem-hosted/recorded-browsers";
import { completeSecondStepWithPasskey } from "@/lib/exomem-hosted/second-step";
import { browserAdmission, secondStepCompleted } from "@/lib/exomem-hosted/second-step-routes";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { credentialField, factorRoute, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/second-step/passkey: completes the second step with a passkey. Body
 * `{response}`. Answers `{success, status: "accepted", destination, requestId}` with the session
 * and device cookies; an invitation's step admits the invitation in the same transaction.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "second_step.passkey", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const body = await readFactorBody(request, ["response"]);
    const completed = await completeSecondStepWithPasskey(
      digest,
      credentialField<AuthenticationResponseJSON>(body),
      signInFactorSettings(),
      browserAdmission(request),
      signingInBrowser(request)
    );
    return secondStepCompleted(request, requestId, completed);
  });
}
