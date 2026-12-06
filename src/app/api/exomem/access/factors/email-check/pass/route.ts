import { NextResponse } from "next/server";
import { normalizeSignInCode } from "@/lib/exomem/access-limits";
import { passEmailCheck } from "@/lib/exomem-hosted/email-check";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/email-check/pass: the emailed check's code. Body `{code}`. A
 * pass is one mailbox proof for the next change within 10 minutes; a wrong code is 403 FACTOR_REFUSED.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.email_check_pass", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    const code = normalizeSignInCode(stringField(await readFactorBody(request, ["code"]), "code") ?? "");
    if (!code) throw exomemErrors.invalidRequest();
    await passEmailCheck(actor, code);
    return json({}, requestId);
  });
}
