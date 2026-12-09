import { NextResponse } from "next/server";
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
      const operation = body.operation;
      if (
        operation !== "registerCeremonyKey" &&
        operation !== "firstTenantLockedStatement" &&
        operation !== "enrolLockWrap" &&
        operation !== "removeLockWrap"
      )
        throw exomemErrors.invalidRequest();
      const ceremonyOperation = operation;
      return json(
        await issueTenantLockChallenge(actor, {
          cellId: cellIdField(body.cellId),
          operation: ceremonyOperation,
          arguments: body.arguments as never,
        }),
        requestId
      );
    }
  );
}
