import { NextResponse } from "next/server";
import { endRecoverySession } from "@/lib/exomem-hosted/recovery";
import { clearRecoveryCookies, resolveRecoveryActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/access/factors/recovery/sign-out: ends the recovery session and clears its cookies. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.recovery_sign_out", { sameOrigin: true }, async (requestId) => {
    await endRecoverySession(await resolveRecoveryActor(request, { mutation: true }));
    const response = json({}, requestId);
    clearRecoveryCookies(response);
    return response;
  });
}
