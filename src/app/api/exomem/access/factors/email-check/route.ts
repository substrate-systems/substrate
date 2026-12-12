import { NextResponse } from "next/server";
import { sendEmailCheck } from "@/lib/exomem-hosted/email-check";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/access/factors/email-check: sends an email check to the account address. Answers `{success, expiresAt, requestId}`. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.email_check_send", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    return json(await sendEmailCheck(actor), requestId, 202);
  });
}
