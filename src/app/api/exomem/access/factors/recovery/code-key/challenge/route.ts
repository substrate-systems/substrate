import { NextResponse } from "next/server";
import { recoverySessionCodeChallenge } from "@/lib/exomem-hosted/recovery";
import { resolveRecoveryActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/recovery/code-key/challenge: a challenge for a code-key
 * signature in a recovery session that an emailed code opened. Answers `{success, challenge,
 * expiresAt, requestId}`; the client signs the SHA-256 of the challenge's bytes.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.recovery_code_challenge", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveRecoveryActor(request, { mutation: true });
    return json(recoverySessionCodeChallenge(actor), requestId);
  });
}
