import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import {
  isTenantLockWaitOperation,
  startTenantLockWait,
} from "@/lib/exomem-hosted/tenant-lock-waits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/wait: ask to export or delete without an unlock secret (a re-key wait is refused until task 5.13). */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.wait.start",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, ["operation"]);
      if (!isTenantLockWaitOperation(body.operation)) throw exomemErrors.invalidRequest();
      const wait = await startTenantLockWait(actor, { operation: body.operation });
      return json({ wait }, requestId);
    }
  );
}
