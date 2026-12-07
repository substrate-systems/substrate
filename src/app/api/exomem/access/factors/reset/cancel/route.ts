import { NextResponse } from "next/server";
import { cancelResetFromHome } from "@/lib/exomem-hosted/sign-in-reset";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/reset/cancel: the signed-in owner's cancel from Home — an
 * owner proof, so it starts the thirty-day cool-down. Answers `{success, reset:
 * "cancelled"|"ended", requestId}`; 404 with no waiting reset.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "sign_in_reset.cancel_home", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    await cancelResetFromHome(actor);
    return json({ reset: "cancelled" }, requestId);
  });
}
