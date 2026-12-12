import { NextResponse } from "next/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import {
  credentialField,
  factorRoute,
  json,
  readFactorBody,
} from "@/lib/exomem-hosted/sign-in-factor-routes";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { cellIdField } from "@/lib/exomem-hosted/tenant-lock-route-input";
import { unlockWithPasskey } from "@/lib/exomem-hosted/tenant-lock-unlock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/unlock/passkey: verify an assertion and serve its wrap. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.unlock.passkey",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, ["cellId", "response", "totpCode"]);
      if (
        body.totpCode !== undefined &&
        body.totpCode !== null &&
        typeof body.totpCode !== "string"
      )
        throw exomemErrors.invalidRequest();
      return json(
        await unlockWithPasskey(actor, {
          cellId: cellIdField(body.cellId),
          response: credentialField<AuthenticationResponseJSON>(body),
          totpCode: body.totpCode as string | null | undefined,
        }),
        requestId
      );
    }
  );
}
