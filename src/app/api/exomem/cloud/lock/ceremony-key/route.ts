import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { registerTenantLockCeremonyKey, tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { cellIdField, proofField } from "@/lib/exomem-hosted/tenant-lock-route-input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/ceremony-key: registers the key once, under its own signed challenge. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.ceremony_key",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, [
        "cellId",
        "publicKey",
        "keyCheckValue",
        "rootKeyVersion",
        "warningAcknowledged",
        "proof",
      ]);
      if (
        typeof body.publicKey !== "string" ||
        typeof body.keyCheckValue !== "string" ||
        typeof body.rootKeyVersion !== "number" ||
        body.warningAcknowledged !== true
      ) {
        throw exomemErrors.invalidRequest();
      }
      await registerTenantLockCeremonyKey(actor, {
        cellId: cellIdField(body.cellId),
        publicKey: body.publicKey,
        keyCheckValue: body.keyCheckValue,
        rootKeyVersion: body.rootKeyVersion,
        warningAcknowledged: true,
        proof: proofField(body.proof),
      });
      return json({}, requestId);
    }
  );
}
