import { NextResponse } from "next/server";
import { resetCancelCodeChallenge } from "@/lib/exomem-hosted/sign-in-reset";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/reset/cancel/code-key/challenge: a fresh challenge for the cancel
 * page's code-key proof, bound to the reset the token names. Answers `{success, tenantId,
 * challenge, codeKeys: [{id, version}], requestId}`; 404 when the account has no code key.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_code_key_challenge", { sameOrigin: false }, async (requestId) => {
    const body = await readFactorBody(request, ["token"]);
    const { tenantId, challenge, codeKeys } = await resetCancelCodeChallenge(stringField(body, "token")!);
    return json({ tenantId, challenge, codeKeys }, requestId);
  });
}
