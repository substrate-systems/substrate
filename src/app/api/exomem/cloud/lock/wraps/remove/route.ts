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
import { cellIdField, proofField } from "@/lib/exomem-hosted/tenant-lock-route-input";
import { removeLockWrap } from "@/lib/exomem-hosted/tenant-lock-wraps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/wraps/remove: remove one wrap under ceremony proof. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.wraps.remove",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, ["cellId", "wrapId", "proof", "totpCode"]);
      if (
        body.totpCode !== undefined &&
        body.totpCode !== null &&
        typeof body.totpCode !== "string"
      )
        throw exomemErrors.invalidRequest();
      await removeLockWrap(actor, {
        cellId: cellIdField(body.cellId),
        wrapId: uuidValue(body.wrapId),
        proof: proofField(body.proof),
        totpCode: body.totpCode as string | null | undefined,
      });
      return json({}, requestId);
    }
  );
}
