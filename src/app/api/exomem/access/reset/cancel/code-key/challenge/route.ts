import { NextResponse } from "next/server";
import { padStartResponse } from "@/lib/exomem-hosted/access";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey, EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "@/lib/exomem-hosted/rate-limit";
import { resetCancelCodeChallenge } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/code-key/challenge: a fresh challenge for the cancel
 * page's code-key proof, bound to the reset the token — or the typed email's waiting reset —
 * names. Body `{token?, email?}`. Answers `{success, tenantId, challenge, codeKeys: [{id,
 * version}], requestId}`; without the token every address gets the same fixed version set —
 * the account's own keys and their versions never leave the server. The ask is bounded per
 * network address on the code-key lane, as options routes are (passkeys decision 15).
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_code_key_challenge", { sameOrigin: true }, async (requestId) => {
    // The tokenless path answers the same way in the same time whatever it found, so it pads
    // to the sign-in start floor; the token already proves the mailbox, so it skips the pad.
    const startedAtMs = performance.now();
    let tokenless = true;
    try {
      const body = await readFactorBody(request, ["token", "email"]);
      tokenless = stringField(body, "token", { optional: true }) === null;
      if (!(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.signInResetCodeNetwork, clientNetworkKey(clientAddressKey(request) ?? "unavailable")))) {
        throw exomemErrors.rateLimited();
      }
      const { tenantId, challenge, codeKeys } = await resetCancelCodeChallenge({
        token: stringField(body, "token", { optional: true }),
        email: stringField(body, "email", { optional: true }),
      });
      return json({ tenantId, challenge, codeKeys }, requestId);
    } finally {
      if (tokenless) await padStartResponse(startedAtMs);
    }
  });
}
