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
import { cellIdField, proofField } from "@/lib/exomem-hosted/tenant-lock-route-input";
import { browserFamily } from "@/lib/exomem-hosted/tenant-lock-passkey-policy";
import { enrolLockWrap } from "@/lib/exomem-hosted/tenant-lock-wraps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/exomem/cloud/lock/wraps: enrol or replace one tenant-lock wrap under ceremony proof. */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(
    request,
    "tenant_lock.wraps.enrol",
    { sameOrigin: tenantLockEnabled() },
    async (requestId) => {
      if (!tenantLockEnabled()) throw exomemErrors.notFound();
      const actor = await resolveFactorActor(request, { mutation: true, ownerOnly: true });
      if (actor.kind !== "owner") throw exomemErrors.sessionInvalid();
      const body = await readFactorBody(request, [
        "cellId",
        "method",
        "wrap",
        "credentialId",
        "prfSalt",
        "password",
        "codeKey",
        "savedCodeConfirmed",
        "response",
        "proof",
        "totpCode",
      ]);
      if (
        body.totpCode !== undefined &&
        body.totpCode !== null &&
        typeof body.totpCode !== "string"
      )
        throw exomemErrors.invalidRequest();
      const result = await enrolLockWrap(actor, {
        cellId: cellIdField(body.cellId),
        arguments: {
          method: body.method,
          wrap: body.wrap,
          credentialId: body.credentialId,
          prfSalt: body.prfSalt,
          password: body.password,
          codeKey: body.codeKey,
        },
        savedCodeConfirmed: body.savedCodeConfirmed === true,
        response:
          body.response === undefined || body.response === null
            ? null
            : credentialField<AuthenticationResponseJSON>(body),
        proof: proofField(body.proof),
        totpCode: body.totpCode as string | null | undefined,
        browser: browserFamily(request.headers.get("user-agent")),
      });
      return json(result, requestId);
    }
  );
}
