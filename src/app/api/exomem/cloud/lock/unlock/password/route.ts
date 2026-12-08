import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { cellIdField } from "@/lib/exomem-hosted/tenant-lock-route-input";
import { unlockWithPassword } from "@/lib/exomem-hosted/tenant-lock-unlock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/unlock/password: verify one check signature and serve the password wrap. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.unlock.password",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, ["cellId", "challenge", "signature", "totpCode"]);
      if (typeof body.challenge !== "string" || typeof body.signature !== "string")
        throw exomemErrors.invalidRequest();
      if (
        body.totpCode !== undefined &&
        body.totpCode !== null &&
        typeof body.totpCode !== "string"
      )
        throw exomemErrors.invalidRequest();
      return json(
        await unlockWithPassword(actor, {
          cellId: cellIdField(body.cellId),
          challenge: body.challenge,
          signature: body.signature,
          totpCode: body.totpCode as string | null | undefined,
        }),
        requestId
      );
    }
  );
}
