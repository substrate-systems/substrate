import { NextResponse } from "next/server";
import { padStartResponse } from "@/lib/exomem-hosted/access";
import { clientNetworkKey, clientNetworkPrefixKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { cancelResetByCodeKey } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField, cancelCodeKeySignaturesField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/code-key: cancels a waiting reset with the typed
 * recovery code's signatures over its challenge — an owner proof, so it starts the thirty-day
 * cool-down. Body `{email, challenge, signatures}`: the account's typed email. Answers
 * `{success, reset: "cancelled", requestId}`. A wrong proof, an unknown address and an account
 * with no waiting reset all get the same 401 FACTOR_REFUSED; a miss counts under
 * signInResetCodeNetwork only, keyed by the /48 prefix.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_code_key", { sameOrigin: true }, async (requestId) => {
    // The path answers the same way in the same time whatever it found, so it pads to the
    // sign-in start floor.
    const startedAtMs = performance.now();
    try {
      const body = await readFactorBody(request, ["email", "challenge", "signatures"]);
      const address = clientAddressKey(request) ?? "unavailable";
      const outcome = await cancelResetByCodeKey(stringField(body, "email")!, {
        challenge: stringField(body, "challenge")!,
        signatures: cancelCodeKeySignaturesField(body),
        network: clientNetworkPrefixKey(address) ?? clientNetworkKey(address),
      });
      return json({ reset: outcome }, requestId);
    } finally {
      await padStartResponse(startedAtMs);
    }
  });
}
