import { NextResponse } from "next/server";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { factorRoute, json, readFactorBody } from "@/lib/exomem-hosted/sign-in-factor-routes";
import { tenantLockEnabled } from "@/lib/exomem-hosted/tenant-lock";
import { cellIdField } from "@/lib/exomem-hosted/tenant-lock-route-input";
import { browserFamily } from "@/lib/exomem-hosted/tenant-lock-passkey-policy";
import {
  passkeyEnrolmentCandidates,
  passkeyUnlockOptions,
} from "@/lib/exomem-hosted/tenant-lock-unlock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/unlock/passkey/options: WebAuthn options for unlock or wrap enrolment. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.unlock.passkey.options",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, ["cellId", "purpose", "credentialId"]);
      if (body.purpose !== "unlock" && body.purpose !== "enrol" && body.purpose !== "candidates")
        throw exomemErrors.invalidRequest();
      if (
        body.credentialId !== undefined &&
        body.credentialId !== null &&
        typeof body.credentialId !== "string"
      ) {
        throw exomemErrors.invalidRequest();
      }
      const browser = browserFamily(request.headers.get("user-agent"));
      if (body.purpose === "candidates") {
        return json(
          {
            candidates: await passkeyEnrolmentCandidates(actor, {
              cellId: cellIdField(body.cellId),
              browser,
            }),
          },
          requestId
        );
      }
      return json(
        {
          options: await passkeyUnlockOptions(actor, {
            cellId: cellIdField(body.cellId),
            purpose: body.purpose,
            credentialId: body.credentialId as string | null | undefined,
            browser,
          }),
        },
        requestId
      );
    }
  );
}
