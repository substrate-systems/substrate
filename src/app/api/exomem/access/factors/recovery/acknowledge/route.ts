import { NextResponse } from "next/server";
import { acknowledgeRecovery } from "@/lib/exomem-hosted/security-card";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/recovery/acknowledge: the owner has seen the apps that the last
 * recovery disconnected, so the card's `recovery` becomes null in every browser. Owner session only.
 * Answers `{success, requestId}`.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.recovery_acknowledge", { sameOrigin: true }, async (requestId) => {
    await acknowledgeRecovery(await resolveFactorActor(request, { mutation: true, ownerOnly: true }));
    return json({}, requestId);
  });
}
