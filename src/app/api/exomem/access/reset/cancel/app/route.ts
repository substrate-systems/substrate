import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { padStartResponse } from "@/lib/exomem-hosted/access";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey, clientNetworkPrefixKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { cancelResetByAppCode } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/app: cancels a waiting reset with two consecutive
 * authenticator-app codes — an owner proof, so it starts the thirty-day cool-down. Body
 * `{email, code, nextCode}`: the account's typed email. Answers `{success, reset: "cancelled",
 * requestId}`. A wrong pair, an unknown address and an account with no waiting reset all get
 * the same 401 FACTOR_REFUSED; a miss counts under signInResetAppNetwork only — never the
 * account's budgets or the app lock — and that network is the /48 prefix, so a holder of many
 * /64s shares one network's tries.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_app", { sameOrigin: true }, async (requestId) => {
    // The path answers the same way in the same time whatever it found, so it pads to the
    // sign-in start floor.
    const startedAtMs = performance.now();
    try {
      const body = await readFactorBody(request, ["email", "code", "nextCode"]);
      const email = stringField(body, "email")!;
      const code = normalizeSignInCode(stringField(body, "code") ?? "");
      const nextCode = normalizeSignInCode(stringField(body, "nextCode") ?? "");
      if (!code || !nextCode || code === nextCode) throw exomemErrors.invalidRequest();
      const address = clientAddressKey(request) ?? "unavailable";
      const outcome = await cancelResetByAppCode(email, { code, nextCode, network: clientNetworkPrefixKey(address) ?? clientNetworkKey(address) }, totpSeedKeyRing());
      return json({ reset: outcome }, requestId);
    } finally {
      await padStartResponse(startedAtMs);
    }
  });
}
