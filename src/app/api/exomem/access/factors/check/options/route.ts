import { NextResponse } from "next/server";
import { passkeyAuthenticationOptions } from "@/lib/exomem-hosted/passkeys";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/access/factors/check/options: options for a passkey check in this session. Answers `{success, options, requestId}`. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.check_options", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    return json({ options: await passkeyAuthenticationOptions({ purpose: "factor_check", actor }, signInFactorSettings()) }, requestId);
  });
}
