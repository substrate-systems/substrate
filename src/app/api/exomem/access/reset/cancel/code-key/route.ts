import { NextResponse } from "next/server";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { cancelResetByCodeKey } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField, cancelCodeKeySignaturesField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/code-key: cancels a waiting reset with the typed recovery
 * code's signatures over its challenge — an owner proof, so it starts the thirty-day cool-down.
 * Body `{token?, email?, challenge, signatures}`: the emailed token, or the account's typed
 * email. Answers `{success, reset: "cancelled"|"ended", requestId}`. Without the token, a wrong
 * proof, an unknown address and an account with no waiting reset all get the same 401
 * FACTOR_REFUSED; a miss counts under signInResetCodeNetwork only.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_code_key", { sameOrigin: false }, async (requestId) => {
    const body = await readFactorBody(request, ["token", "email", "challenge", "signatures"]);
    const outcome = await cancelResetByCodeKey(
      { token: stringField(body, "token", { optional: true }), email: stringField(body, "email", { optional: true }) },
      {
        challenge: stringField(body, "challenge")!,
        signatures: cancelCodeKeySignaturesField(body),
        network: clientNetworkKey(clientAddressKey(request) ?? "unavailable"),
      }
    );
    return json({ reset: outcome }, requestId);
  });
}
