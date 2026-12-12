import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { lockStatus } from "@/lib/exomem-hosted/tenant-lock-unlock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/exomem/cloud/lock: metadata about the tenant lock, never key or wrap material. */
export async function GET(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.status",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: false, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      return json(await lockStatus(actor), requestId);
    }
  );
}
