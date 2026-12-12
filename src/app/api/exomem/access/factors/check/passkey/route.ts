import { NextResponse } from "next/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { checkPasskeyInSession } from "@/lib/exomem-hosted/passkeys";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { credentialField, factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/access/factors/check/passkey: a passkey check; opens 15 minutes of factor changes. Body `{response}`. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.check_passkey", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    const body = await readFactorBody(request, ["response"]);
    await checkPasskeyInSession(actor, credentialField<AuthenticationResponseJSON>(body), signInFactorSettings());
    return json({}, requestId);
  });
}
