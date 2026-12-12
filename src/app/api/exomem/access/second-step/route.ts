import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { readSecondStep } from "@/lib/exomem-hosted/second-step";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/exomem/access/second-step: what the second step may offer, from its cookie. Answers
 * `{success, secondStep: {passkey, authenticatorApp: "active"|"locked"|null, recoveryCode,
 * invitation, expiresAt, reset}, requestId}`; 401 SECOND_STEP_INVALID when the step is gone.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return factorRoute(request, "second_step.read", { sameOrigin: false }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    return json({ secondStep: await readSecondStep(digest, signInFactorSettings().resetOn) }, requestId);
  });
}
