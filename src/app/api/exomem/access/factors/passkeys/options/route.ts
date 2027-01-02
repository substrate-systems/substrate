import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { passkeyRegistrationOptions } from "@/lib/exomem-hosted/passkeys";
import { signInFactorSettingsFor } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/passkeys/options: registration options for "Add a passkey" or
 * "Add a security key". Body `{kind: "passkey" | "security_key"}`. Answers `{success, options, requestId}`.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.passkey_options", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    const { kind } = await readFactorBody(request, ["kind"]);
    if (kind !== "passkey" && kind !== "security_key") throw exomemErrors.invalidRequest();
    return json({ options: await passkeyRegistrationOptions(actor, kind, signInFactorSettingsFor(actor.tenantId)) }, requestId);
  });
}
