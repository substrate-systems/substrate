import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { padStartResponse } from "@/lib/exomem-hosted/access";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey } from "@/lib/exomem-hosted/rate-limit";
import { cancelResetByAppCode } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/app: cancels a waiting reset with two consecutive
 * authenticator-app codes — an owner proof, so it starts the thirty-day cool-down. Body
 * `{token?, email?, code, nextCode}`: the emailed token, or the account's typed email when the
 * token never arrived. Answers `{success, reset: "cancelled"|"ended", requestId}`. Without the
 * token, a wrong pair, an unknown address and an account with no waiting reset all get the same
 * 401 FACTOR_REFUSED; a miss counts under signInResetAppNetwork only — never the account's
 * budgets or the app lock.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_app", { sameOrigin: true }, async (requestId) => {
    // The tokenless path answers the same way in the same time whatever it found, so it pads
    // to the sign-in start floor; the token already proves the mailbox, so it skips the pad.
    const startedAtMs = performance.now();
    let tokenless = true;
    try {
      const body = await readFactorBody(request, ["token", "email", "code", "nextCode"]);
      const code = normalizeSignInCode(stringField(body, "code") ?? "");
      const nextCode = normalizeSignInCode(stringField(body, "nextCode") ?? "");
      if (!code || !nextCode || code === nextCode) throw exomemErrors.invalidRequest();
      tokenless = stringField(body, "token", { optional: true }) === null;
      const outcome = await cancelResetByAppCode(
        { token: stringField(body, "token", { optional: true }), email: stringField(body, "email", { optional: true }) },
        { code, nextCode, network: clientNetworkKey(clientAddressKey(request) ?? "unavailable") },
        totpSeedKeyRing()
      );
      return json({ reset: outcome }, requestId);
    } finally {
      if (tokenless) await padStartResponse(startedAtMs);
    }
  });
}
