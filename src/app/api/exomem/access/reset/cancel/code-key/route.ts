import { NextResponse } from "next/server";
import { padStartResponse } from "@/lib/exomem-hosted/access";
import { clientNetworkKey, clientNetworkPrefixKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey, EXOMEM_RATE_LIMITS, giveBackExomemRateLimit, takeExomemRateLimit } from "@/lib/exomem-hosted/rate-limit";
import { NO_KEYS_SIDE_RECORDS } from "@/lib/exomem-hosted/ceremony-proof";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { cancelResetByCodeKey } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField, cancelCodeKeySignaturesField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The keys side's records (its lock state) do not exist in this repository yet: no reset can
// exist before they are wired, so the whole cancel surface answers 404 until then.
const records = NO_KEYS_SIDE_RECORDS;

/**
 * POST /api/exomem/access/reset/cancel/code-key: cancels a waiting reset with the typed
 * recovery code's signatures over its challenge — an owner proof, so it sets the restart
 * block. Body `{email, challenge, signatures}`: the account's typed email. Answers
 * `{success, reset: "cancelled", requestId}`. A wrong proof, an unknown address and an account
 * with no waiting reset all get the same 401 FACTOR_REFUSED; a code key is a 128-bit secret,
 * so the proof draws no rate lane at all.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_code_key", { sameOrigin: true }, async (requestId) => {
    // The path answers the same way in the same time whatever it found, so it pads to the
    // sign-in start floor.
    const startedAtMs = performance.now();
    try {
      if (!records.wired) throw exomemErrors.notFound();
      const body = await readFactorBody(request, ["email", "challenge", "signatures"]);
      const address = clientAddressKey(request) ?? "unavailable";
      const network = clientNetworkPrefixKey(address) ?? clientNetworkKey(address);
      if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.signInResetCancelNetwork, network))) {
        throw exomemErrors.rateLimited();
      }
      const outcome = await cancelResetByCodeKey(stringField(body, "email")!, {
        challenge: stringField(body, "challenge")!,
        signatures: cancelCodeKeySignaturesField(body),
        network,
      });
      await giveBackExomemRateLimit(EXOMEM_RATE_LIMITS.signInResetCancelNetwork, network);
      return json({ reset: outcome }, requestId);
    } finally {
      await padStartResponse(startedAtMs);
    }
  });
}
