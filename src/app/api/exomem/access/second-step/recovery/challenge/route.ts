import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { recoveryChallenge } from "@/lib/exomem-hosted/recovery";
import { pendingDigestFromRequest } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/second-step/recovery/challenge: a fresh challenge for a recovery code.
 * Answers `{success, tenantId, challenge: hex, codeKeys: [{id, version}], requestId}`: the client
 * derives each version's key for this account. 404 when the account has no code key.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "second_step.recovery_challenge", { sameOrigin: true }, async (requestId) => {
    const digest = pendingDigestFromRequest(request);
    if (!digest) throw exomemErrors.secondStepInvalid();
    const { tenantId, challenge, codeKeys } = await recoveryChallenge(digest);
    return json({ tenantId, challenge, codeKeys }, requestId);
  });
}
