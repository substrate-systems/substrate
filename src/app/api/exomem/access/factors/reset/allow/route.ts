import { NextResponse } from "next/server";
import { allowSignInReset } from "@/lib/exomem-hosted/sign-in-reset";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/reset/allow: the signed-in owner's "Allow a reset again" on
 * Home — lifts the restart block an owner-proved cancel sets, from a session whose
 * `auth_methods` hold a factor. Answers `{success, reset: "allowed", requestId}`; 404 with no
 * block standing or no factor in the session.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.allow_home", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    await allowSignInReset(actor);
    return json({ reset: "allowed" }, requestId);
  });
}
