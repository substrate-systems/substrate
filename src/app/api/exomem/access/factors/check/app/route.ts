import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { checkAppInSession } from "@/lib/exomem-hosted/authenticator-app";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { totpSeedKeyRing } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/check/app: an authenticator-app check. Body `{code}`. A wrong
 * code is 403 FACTOR_REFUSED and spends one of the session's 10 checks (429 SESSION_CHECKS_SPENT after).
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.check_app", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    const code = normalizeSignInCode(stringField(await readFactorBody(request, ["code"]), "code") ?? "");
    if (!code) throw exomemErrors.invalidRequest();
    await checkAppInSession(actor, code, totpSeedKeyRing());
    return json({}, requestId);
  });
}
