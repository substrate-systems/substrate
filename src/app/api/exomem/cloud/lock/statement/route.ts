import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { signFirstTenantLockedStatement, tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { cellIdField, proofField } from "@/lib/exomem-hosted/tenant-lock-route-input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/statement: the cell's first signed tenant-locked mode statement. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "tenant_lock.statement", { sameOrigin: tenantLockEnabled() }, async (requestId) => {
    if (!tenantLockEnabled()) throw exomemErrors.notFound();
    const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
    if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
    const body = await readFactorBody(request, ["cellId", "recipient", "codeKeys", "proof"]);
    if (typeof body.recipient !== "string" || !Array.isArray(body.codeKeys)) throw exomemErrors.invalidRequest();
    return json(await signFirstTenantLockedStatement(actor, {
      cellId: cellIdField(body.cellId),
      recipient: body.recipient,
      codeKeys: body.codeKeys,
      proof: proofField(body.proof),
    }), requestId);
  });
}
