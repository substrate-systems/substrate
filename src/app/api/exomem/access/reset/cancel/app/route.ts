import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { cancelResetByAppCode } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/app: cancels the token's waiting reset with an
 * authenticator-app code — an owner proof, so it starts the thirty-day cool-down. Answers
 * `{success, reset: "cancelled"|"ended", requestId}`; a wrong code is 401 FACTOR_REFUSED and
 * counts under signInResetAppNetwork.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_app", { sameOrigin: false }, async (requestId) => {
    const body = await readFactorBody(request, ["token", "code"]);
    const code = normalizeSignInCode(stringField(body, "code") ?? "");
    if (!code) throw exomemErrors.invalidRequest();
    const outcome = await cancelResetByAppCode(
      stringField(body, "token")!,
      { code, network: clientNetworkKey(clientAddressKey(request) ?? "unavailable") },
      totpSeedKeyRing()
    );
    return json({ reset: outcome }, requestId);
  });
}
