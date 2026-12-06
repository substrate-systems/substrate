import { NextResponse } from "next/server";
import { readSecurityCard } from "@/lib/exomem-hosted/security-card";
import { signInFactorSettings } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/exomem/access/factors: Home's security card, for an owner or a recovery session.
 * Answers `{success, card: SecurityCard, factorsOn, passkeysOffered, requestId}`.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.read", { sameOrigin: false }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: false });
    const settings = signInFactorSettings();
    return json(
      { card: await readSecurityCard(actor), factorsOn: settings.factorsOn, passkeysOffered: settings.passkeysOffered },
      requestId
    );
  });
}
