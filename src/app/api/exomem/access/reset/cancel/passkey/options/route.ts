import { NextResponse } from "next/server";
import { resetCancelPasskeyOptions } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/passkey/options: the WebAuthn request options of the cancel
 * page's passkey proof, bound to the reset the token names. Answers `{success, options, requestId}`.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_passkey_options", { sameOrigin: false }, async (requestId) => {
    const body = await readFactorBody(request, ["token"]);
    const options = await resetCancelPasskeyOptions(stringField(body, "token")!, signInFactorSettings());
    return json({ options }, requestId);
  });
}
