import { NextResponse } from "next/server";
import { resetCancelCodeChallenge } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/code-key/challenge: a fresh challenge for the cancel
 * page's code-key proof, bound to the reset the token — or the typed email's waiting reset —
 * names. Body `{token?, email?}`. Answers `{success, tenantId, challenge, codeKeys: [{id,
 * version}], requestId}`; without the token every address gets the same fixed version set —
 * the account's own keys and their versions never leave the server.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_code_key_challenge", { sameOrigin: false }, async (requestId) => {
    const body = await readFactorBody(request, ["token", "email"]);
    const { tenantId, challenge, codeKeys } = await resetCancelCodeChallenge({
      token: stringField(body, "token", { optional: true }),
      email: stringField(body, "email", { optional: true }),
    });
    return json({ tenantId, challenge, codeKeys }, requestId);
  });
}
