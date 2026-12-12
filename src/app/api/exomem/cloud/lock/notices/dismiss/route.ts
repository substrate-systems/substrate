import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import {
  factorRoute,
  json,
  readFactorBody,
  uuidValue,
} from "@/lib/exomem-hosted/sign-in-factor-routes";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { dismissTenantLockHomeNotice } from "@/lib/exomem-hosted/tenant-lock-notices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/notices/dismiss: mark one of the owner's Home notices seen. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.notices.dismiss",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      if (actor.reviewer) throw exomemErrors.entitlementDenied();
      const body = await readFactorBody(request, ["noticeId"]);
      await dismissTenantLockHomeNotice(actor, uuidValue(body.noticeId));
      return json({}, requestId);
    }
  );
}
