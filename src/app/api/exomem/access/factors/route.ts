import { NextResponse } from "next/server";
import { readSecurityCard } from "@/lib/exomem-hosted/security-card";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/exomem/access/factors: Home's security card, for an owner or a recovery session.
 * Answers `{success, tenantId, card: SecurityCard, factorsOn, passkeysOffered, webauthn, requestId}`.
 * `webauthn` is `{rpId, userHandle}` for the browser's signal calls, or null while passkeys are not
 * offered here or the account never held one.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.read", { sameOrigin: false }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: false });
    const settings = signInFactorSettings();
    const { card, webauthnUserHandle } = await readSecurityCard(actor);
    const webauthn =
      settings.passkeysOffered && settings.rpId && webauthnUserHandle ? { rpId: settings.rpId, userHandle: webauthnUserHandle } : null;
    return json(
      { tenantId: actor.tenantId, card, factorsOn: settings.factorsOn, passkeysOffered: settings.passkeysOffered, webauthn },
      requestId
    );
  });
}
