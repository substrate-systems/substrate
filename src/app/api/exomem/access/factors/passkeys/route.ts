import { NextResponse } from "next/server";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { readCodeKeyInput } from "@/lib/exomem-hosted/code-keys";
import { exomemErrors } from "@/lib/exomem-hosted/errors";
import { registerPasskey } from "@/lib/exomem-hosted/passkeys";
import { recoveryFinished } from "@/lib/exomem-hosted/second-step-routes";
import { signInFactorSettingsFor } from "@/lib/exomem-hosted/sign-in-factor-settings";
import { resolveFactorActor } from "@/lib/exomem-hosted/sign-in-factor-cookies";
import { credentialField, factorRoute, json, readFactorBody, stringField } from "@/lib/exomem-hosted/sign-in-factor-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/exomem/access/factors/passkeys: verifies a registration and stores the passkey.
 * Body `{response, kind, name?, recoveryCodeKey?: {kind: "recovery", version, publicKey}}`; the
 * first factor of an account without a recovery code key needs `recoveryCodeKey` (409
 * RECOVERY_CODE_REQUIRED). Answers `{success, passkeyId, requestId}`; from a recovery session,
 * `{success, passkeyId, status: "recovered", destination, requestId}` with the owner session's cookies.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return factorRoute(request, "factors.passkey_add", { sameOrigin: true }, async (requestId) => {
    const actor = await resolveFactorActor(request, { mutation: true });
    const body = await readFactorBody(request, ["response", "kind", "name", "recoveryCodeKey"]);
    if (body.kind !== "passkey" && body.kind !== "security_key") throw exomemErrors.invalidRequest();
    const added = await registerPasskey(
      actor,
      {
        response: credentialField<RegistrationResponseJSON>(body),
        kind: body.kind,
        name: stringField(body, "name", { optional: true }),
        recoveryCodeKey: body.recoveryCodeKey == null ? null : readCodeKeyInput(body.recoveryCodeKey),
      },
      signInFactorSettingsFor(actor.tenantId)
    );
    if (added.ownerSession) return recoveryFinished(request, requestId, { passkeyId: added.passkeyId }, added.ownerSession);
    return json({ passkeyId: added.passkeyId }, requestId);
  });
}
