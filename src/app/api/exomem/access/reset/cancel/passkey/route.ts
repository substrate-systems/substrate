import { NextResponse } from "next/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { cancelResetByPasskey } from "@/lib/exomem-hosted/sign-in-reset";
import { credentialField, factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/passkey: cancels the token's waiting reset with a passkey
 * assertion (`factor_check`; decision 4) and grants no session. Body `{token, response}`.
 * Answers `{success, reset: "cancelled"|"ended", requestId}`; a refused assertion is 401
 * FACTOR_REFUSED.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_passkey", { sameOrigin: false }, async (requestId) => {
    const body = await readFactorBody(request, ["token", "response"]);
    const outcome = await cancelResetByPasskey(
      stringField(body, "token")!,
      credentialField<AuthenticationResponseJSON>(body),
      signInFactorSettings()
    );
    return json({ reset: outcome }, requestId);
  });
}
