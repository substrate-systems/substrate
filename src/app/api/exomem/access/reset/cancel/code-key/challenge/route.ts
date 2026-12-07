import { NextResponse } from "next/server";
import { padStartResponse } from "@/lib/exomem-hosted/access";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { clientNetworkKey, clientNetworkPrefixKey } from "@/lib/exomem-hosted/oauth-http";
import { clientAddressKey, EXOMEM_RATE_LIMITS, takeExomemRateLimit } from "@/lib/exomem-hosted/rate-limit";
import { NO_KEYS_SIDE_RECORDS } from "@/lib/exomem-hosted/ceremony-proof";
import { resetCancelCodeChallenge } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The keys side's records (its lock state) do not exist in this repository yet: no reset can
// exist before they are wired, so the whole cancel surface answers 404 until then.
const records = NO_KEYS_SIDE_RECORDS;

/**
 * POST /api/exomem/access/reset/cancel/code-key/challenge: a fresh challenge for the cancel
 * page's code-key proof, bound to the typed email's waiting reset when one waits. Body
 * `{email}`. Answers `{success, tenantId, challenge, codeKeys: [{id, version}], requestId}`;
 * every address gets the same fixed version set — the account's own keys and their versions
 * never leave the server. The ask is bounded per /48 prefix plus the typed address on its own
 * challenge lane — asking for a challenge spends nothing of the code-key cancel's tries.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_code_key_challenge", { sameOrigin: true }, async (requestId) => {
    // The path answers the same way in the same time whatever it found, so it pads to the
    // sign-in start floor.
    const startedAtMs = performance.now();
    try {
      if (!records.wired) throw exomemErrors.notFound();
      const body = await readFactorBody(request, ["email"]);
      const address = clientAddressKey(request) ?? "unavailable";
      const network = clientNetworkPrefixKey(address) ?? clientNetworkKey(address);
      const email = stringField(body, "email")!;
      if (
        !(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.signInResetCancelNetwork, network)) ||
        !(await takeExomemRateLimit(EXOMEM_RATE_LIMITS.signInResetCodeChallenge, `${network} ${email.trim().toLowerCase()}`))
      ) {
        throw exomemErrors.rateLimited();
      }
      const { tenantId, challenge, codeKeys } = await resetCancelCodeChallenge(stringField(body, "email")!);
      return json({ tenantId, challenge, codeKeys }, requestId);
    } finally {
      await padStartResponse(startedAtMs);
    }
  });
}
