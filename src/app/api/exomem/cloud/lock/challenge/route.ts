import { NextResponse } from "next/server";
import { isIssuedCeremonyOperation } from "@/lib/exomem/ceremony-protocol";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { issueTenantLockChallenge, tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { cellIdField } from "@/lib/exomem-hosted/tenant-lock-route-input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/challenge: one 5-minute challenge, bound before issue. Dark unless EXOMEM_TENANT_LOCK=true. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.challenge",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, ["cellId", "operation", "arguments"]);
      // A `chosen`-challenge operation never takes an issued one: its client picks the bytes.
      if (!isIssuedCeremonyOperation(body.operation)) throw exomemErrors.invalidRequest();
      return json(
        await issueTenantLockChallenge(actor, {
          cellId: cellIdField(body.cellId),
          operation: body.operation,
          arguments: body.arguments as never,
        }),
        requestId
      );
    }
  );
}
