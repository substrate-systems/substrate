import { NextResponse } from "next/server";
import { dismissFactorRecommendation } from "@/lib/exomem-hosted/security-card";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/recommendation/dismiss: Home's "Not now", kept for the account so
 * every browser stops showing the recommendation. Owner session only. Answers `{success, dismissedAt,
 * requestId}`.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.recommendation_dismiss", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    return json({ dismissedAt: await dismissFactorRecommendation(actor) }, requestId);
  });
}
