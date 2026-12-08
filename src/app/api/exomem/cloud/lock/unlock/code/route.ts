import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { cellIdField } from "@/lib/exomem-hosted/tenant-lock-route-input";
import { unlockCodeWrap } from "@/lib/exomem-hosted/tenant-lock-unlock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/unlock/code: serve a recovery or contact code wrap. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.unlock.code",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, ["cellId", "kind", "totpCode"]);
      if (body.kind !== "recovery" && body.kind !== "contact") throw exomemErrors.invalidRequest();
      if (
        body.totpCode !== undefined &&
        body.totpCode !== null &&
        typeof body.totpCode !== "string"
      )
        throw exomemErrors.invalidRequest();
      return json(
        await unlockCodeWrap(actor, {
          cellId: cellIdField(body.cellId),
          kind: body.kind,
          totpCode: body.totpCode as string | null | undefined,
        }),
        requestId
      );
    }
  );
}
