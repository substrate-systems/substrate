import { NextResponse } from "next/server";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { cancelResetByCodeKey } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField, codeKeySignaturesField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/code-key: cancels the token's waiting reset with the
 * typed recovery code's signatures over its challenge, one per active code key — an owner
 * proof, so it starts the thirty-day cool-down. Body `{token, challenge, signatures}`.
 * Answers `{success, reset: "cancelled"|"ended", requestId}`; no verified signature is 401
 * FACTOR_REFUSED and counts under signInResetCodeNetwork.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_code_key", { sameOrigin: false }, async (requestId) => {
    const body = await readFactorBody(request, ["token", "challenge", "signatures"]);
    const outcome = await cancelResetByCodeKey(stringField(body, "token")!, {
      challenge: stringField(body, "challenge")!,
      signatures: codeKeySignaturesField(body),
      network: clientNetworkKey(clientAddressKey(request) ?? "unavailable"),
    });
    return json({ reset: outcome }, requestId);
  });
}
